const db = require('../config/db');
const complianceDocs = require('../services/complianceDocs');
// Per-document status/page count for a staff row (alias sp); no file URLs.
const STAFF_COMPLIANCE_SUMMARY_SQL = complianceDocs.complianceSummarySql('cd.staff_profile_id = sp.staff_profile_id');

// Grama Niladhari / Police report files sent with the proxy create / edit staff forms.
const complianceFilesFromForm = (files) => ({
    GRAMA_NILADHARI: (files && files.grama_niladhari) || [],
    POLICE_REPORT: (files && files.police_report) || [],
});

// Adds the form's files as compliance document pages (uploaded by the admin).
// Returns null on success, or an error message (the profile itself was saved).
async function addComplianceFormFiles(req, owner, complianceFiles) {
    let actorName = 'Admin';
    try { actorName = (await require('../utils/activityLogger').resolveActorName(req.user.user_id)) || 'Admin'; } catch { /* keep default */ }
    const actor = { kind: 'ADMIN', userId: req.user.user_id, name: actorName };
    const errors = [];
    for (const docType of complianceDocs.DOC_TYPE_KEYS) {
        const files = complianceFiles[docType];
        if (!files.length) continue;
        try {
            await complianceDocs.addPages(owner, docType, files, actor);
            try {
                await logActivity({
                    actorUserId: actor.userId, actorName, actorRole: null,
                    actionType: 'COMPLIANCE_DOC_PAGES_ADDED', entityType: 'STAFF_PROFILE', entityId: String(owner.id),
                    details: { staff_name: owner.name, document: complianceDocs.DOC_TYPES[docType].label, pages_added: files.length, uploaded_by: 'ADMIN' },
                });
            } catch (logErr) {
                console.error('Activity log failed (compliance form pages):', logErr.message);
            }
        } catch (e) {
            errors.push(`${complianceDocs.DOC_TYPES[docType].label}: ${e.message}`);
        }
    }
    return errors.length ? errors.join(' ') : null;
}
const { buildCeftExport, buildLine, periodAmount, paidForPeriod, PERIOD_FIGURES_JOIN, WORK_DAY_SQL, WORK_DAY_JOIN } = require('../services/ceftExport');
const bcrypt = require('bcrypt');
const { userHasPermission } = require('../middleware/authMiddleware');
const { sendStaffDeductionNotice, sendStaffBonusNotice, sendStaffSalarySheet, sendStaffAccountCreated } = require('../utils/metaWhatsapp');
const { sendSms } = require('../utils/sms');
const { logActivity } = require('../utils/activityLogger');
const { getSalaryBreakdown, getSalaryEarnedBefore, getSalaryEarnedTotal } = require('../services/salaryLedger');
const { transactionEditColumns } = require('../utils/editedAmount');
const { generateAndUploadSalarySheet } = require('../utils/salaryPdf');
const { creditRecruiterForStaff } = require('../services/recruiterService');
const { resolveBankAccountId } = require('../utils/pettyCash');
const { parsePaymentDate } = require('../utils/paymentDate');
const { toDbMonth, toDbMonthOr } = require('../services/salaryMonth');
const payoutDays = require('../services/staffPayoutDays');
const { toE164, toE164ListWithNames, isValidPhone } = require('../utils/phone');
const { isValidNic, normalizeNic, NIC_FORMAT_MESSAGE } = require('../utils/nic');
const { resolveCity } = require('../utils/cityHelper');

const _MONTH_NAMES = ['January','February','March','April','May','June','July','August','September','October','November','December'];
const _METHOD_LABELS = { BANK_TRANSFER: 'Bank Transfer', CASH: 'Cash', CHEQUE: 'Cheque' };
const _VALID_PAYOUT_METHODS = ['BANK_TRANSFER', 'CASH', 'CHEQUE'];

function _extractActorRole(role) {
    const raw = Array.isArray(role) ? role[0] : role;
    return typeof raw === 'string' ? raw.replace(/\{|\}/g, '').split(',')[0].trim() : String(raw);
}

// Self-service routes (bank accounts, etc.) are shared between the staff-app owner and
// internal admins. SUPER_ADMIN always passes; other internal roles need the matching
// staff_permissions grant; anyone else is only allowed onto their own staff_profile_id.
async function _canAccessStaffRecord(req, staff_profile_id, permissionKey) {
    const actorRole = _extractActorRole(req.user.role);
    if (actorRole === 'SUPER_ADMIN') return true;

    if (await userHasPermission(req.user, permissionKey)) return true;

    const ownProfile = await db.query('SELECT staff_profile_id FROM staff_profiles WHERE user_id = $1', [req.user.user_id]);
    return ownProfile.rows.length > 0 && String(ownProfile.rows[0].staff_profile_id) === String(staff_profile_id);
}

// paidAt (optional): the payout's own date, printed as the payment date on the sheet.
// Omitted → today (a payout being recorded now). Passed when regenerating an older payout.
async function _sendSalaryPayoutNotifications(staffProfileId, payoutAmount, paymentMethod, referenceNumber, notes, staffPaymentId, monthYear, autoSend, paidAt = null) {
    const staffRes = await db.query(`
        SELECT sp.full_name, sp.designation, u.mobile_number
        FROM staff_profiles sp
        JOIN users u ON sp.user_id = u.user_id
        WHERE sp.staff_profile_id = $1
    `, [staffProfileId]);

    if (!staffRes.rows.length || !staffRes.rows[0].mobile_number) return;
    const staff = staffRes.rows[0];

    // The sheet is for the payout's salary month, whatever date it was paid on.
    if (staffPaymentId) {
        const sm = await db.query(`SELECT to_char(salary_month, 'YYYY-MM') AS m FROM staff_payments_tracking WHERE staff_payment_id = $1`, [staffPaymentId]);
        if (sm.rows[0]?.m) {
            const [year, month] = sm.rows[0].m.split('-').map(Number);
            monthYear = { year, month };
        }
    }

    const params = [staffProfileId];
    let plainMonthFilter = '';
    if (monthYear) {
        params.push(monthYear.year, monthYear.month);
        plainMonthFilter = `AND COALESCE(salary_month, date_trunc('month', created_at)::date) = make_date($2::int, $3::int, 1)`;
    }

    // Salary goes by the day worked; bonuses/deductions/advances by the date made.
    const breakdownRes = { rows: await getSalaryBreakdown(db, staffProfileId, monthYear || {}) };

    const deductionsRes = await db.query(`
        SELECT amount, notes AS reason, created_at
        FROM transactions
        WHERE staff_profile_id = $1 AND category = 'STAFF_DEDUCTION' ${plainMonthFilter}
        ORDER BY created_at
    `, params);

    const bonusesRes = await db.query(`
        SELECT amount, notes AS reason, created_at
        FROM transactions
        WHERE staff_profile_id = $1 AND category = 'STAFF_BONUS' ${plainMonthFilter}
        ORDER BY created_at
    `, params);

    const advancesRes = await db.query(`
        SELECT amount, notes, created_at
        FROM transactions
        WHERE staff_profile_id = $1 AND category = 'STAFF_ADVANCE' ${plainMonthFilter}
        ORDER BY created_at
    `, params);

    // Previous payouts in the same period (exclude the current one just inserted)
    let priorPayoutsRes = { rows: [] };
    if (monthYear && staffPaymentId) {
        priorPayoutsRes = await db.query(`
            SELECT amount_paid, paid_at, payment_method, reference_number
            FROM staff_payments_tracking
            WHERE staff_profile_id = $1
              AND COALESCE(salary_month, date_trunc('month', paid_at)::date) = make_date($2::int, $3::int, 1)
              AND staff_payment_id != $4
              AND status IS DISTINCT FROM 'VOIDED'
            ORDER BY paid_at
        `, [staffProfileId, monthYear.year, monthYear.month, staffPaymentId]);
    }

    // Outstanding balance carried over from all months before the selected one
    let previous_leftover = 0;
    if (monthYear) {
        const [preSalary, preTxnRes, prePayRes] = await Promise.all([
            getSalaryEarnedBefore(db, staffProfileId, monthYear.year, monthYear.month),
            db.query(`
                SELECT
                    COALESCE(SUM(CASE WHEN category = 'STAFF_BONUS'     THEN amount ELSE 0 END), 0) AS pre_bonuses,
                    COALESCE(SUM(CASE WHEN category = 'STAFF_DEDUCTION' THEN amount ELSE 0 END), 0) AS pre_deductions,
                    COALESCE(SUM(CASE WHEN category = 'STAFF_ADVANCE'   THEN amount ELSE 0 END), 0) AS pre_advances
                FROM transactions
                WHERE staff_profile_id = $1
                  AND category IN ('STAFF_BONUS', 'STAFF_DEDUCTION', 'STAFF_ADVANCE')
                  AND COALESCE(salary_month, date_trunc('month', created_at)::date) < make_date($2::int, $3::int, 1)
            `, [staffProfileId, monthYear.year, monthYear.month]),
            db.query(`
                SELECT COALESCE(SUM(amount_paid), 0) AS pre_payouts
                FROM staff_payments_tracking
                WHERE staff_profile_id = $1
                  AND status IS DISTINCT FROM 'VOIDED'
                  AND COALESCE(salary_month, date_trunc('month', paid_at)::date) < make_date($2::int, $3::int, 1)
            `, [staffProfileId, monthYear.year, monthYear.month]),
        ]);
        const pre = preTxnRes.rows[0];
        previous_leftover = Math.round((parseFloat(preSalary) + parseFloat(pre.pre_bonuses) - parseFloat(pre.pre_deductions) - parseFloat(pre.pre_advances) - parseFloat(prePayRes.rows[0].pre_payouts)) * 100) / 100;
    }

    const now = new Date();
    const monthLabel = monthYear
        ? `${_MONTH_NAMES[monthYear.month - 1]} ${monthYear.year}`
        : `${_MONTH_NAMES[now.getMonth()]} ${now.getFullYear()}`;
    const _dateOpts = { day: 'numeric', month: 'short', year: 'numeric' };
    const paymentDate = (paidAt ? new Date(paidAt) : now).toLocaleDateString('en-GB', _dateOpts);
    const generatedAt = now.toLocaleDateString('en-GB', _dateOpts);
    const lkrFmt = new Intl.NumberFormat('en-LK', { style: 'currency', currency: 'LKR', maximumFractionDigits: 2 });
    const formattedAmount = lkrFmt.format(payoutAmount);

    // Net payable = what was outstanding before this payout (shown in the template)
    const _grossTotal        = breakdownRes.rows.reduce((s, r) => s + parseFloat(r.total_salary_earned || 0), 0);
    const _totalDeductions   = deductionsRes.rows.reduce((s, r) => s + parseFloat(r.amount || 0), 0);
    const _totalAdvances     = advancesRes.rows.reduce((s, r) => s + parseFloat(r.amount || 0), 0);
    const _totalPriorPayouts = priorPayoutsRes.rows.reduce((s, r) => s + parseFloat(r.amount_paid || 0), 0);
    const _totalBonuses      = bonusesRes.rows.reduce((s, r) => s + parseFloat(r.amount || 0), 0);
    const _monthNet          = (_grossTotal + _totalBonuses - _totalDeductions - _totalAdvances - _totalPriorPayouts);
    const _netPayable        = _monthNet + previous_leftover;
    const formattedNetPayable = lkrFmt.format(_netPayable);

    // A payout recorded against specific days lists those days (and its bonus / deduction /
    // rounding lines) on the sheet instead of the month breakdown.
    let paidDays = null;
    let payoutLines = [];
    if (staffPaymentId) {
        const bd = await payoutDays.getPayoutBreakdown(db, staffPaymentId);
        if (bd.days.length) { paidDays = bd.days; payoutLines = bd.lines; }
    }

    const pdfUrl = await generateAndUploadSalarySheet({
        paid_days: paidDays,
        payout_lines: payoutLines,
        staff_name: staff.full_name,
        designation: staff.designation,
        payment_amount: payoutAmount,
        payment_date: paymentDate,
        payment_method: paymentMethod,
        reference_number: referenceNumber,
        notes,
        month_label: monthLabel,
        generated_at: generatedAt,
        breakdown: breakdownRes.rows,
        bonuses: bonusesRes.rows,
        deductions: deductionsRes.rows,
        advances: advancesRes.rows,
        prior_payouts: priorPayoutsRes.rows,
        previous_leftover,
    });

    if (staffPaymentId) {
        await db.query(
            `UPDATE staff_payments_tracking SET salary_sheet_url = $1 WHERE staff_payment_id = $2`,
            [pdfUrl, staffPaymentId]
        );
    }

    if (autoSend) {
        const methodLabel = _METHOD_LABELS[paymentMethod] || paymentMethod || 'Bank Transfer';

        await sendStaffSalarySheet(
            staff.mobile_number,
            staff.full_name,
            monthLabel,
            formattedNetPayable,
            formattedAmount,
            paymentDate,
            methodLabel,
            referenceNumber || 'N/A',
            pdfUrl
        );

        await sendSms(
            staff.mobile_number,
            `VCare Nursing: Your ${monthLabel} salary of ${formattedAmount} has been paid via ${methodLabel}.${referenceNumber ? ' Ref: ' + referenceNumber + '.' : ''} Net payable was ${formattedNetPayable}. Check WhatsApp for your full salary sheet.`,
            'staff_salary_payout'
        );
    }
}

// Resend WhatsApp + SMS for an existing payout record (no PDF regeneration)
async function _sendNotificationForPayoutId(staffPaymentId) {
    const payoutRes = await db.query(`
        SELECT spt.*, sp.full_name, sp.designation, u.mobile_number
        FROM staff_payments_tracking spt
        JOIN staff_profiles sp ON spt.staff_profile_id = sp.staff_profile_id
        JOIN users u ON sp.user_id = u.user_id
        WHERE spt.staff_payment_id = $1
    `, [staffPaymentId]);

    if (!payoutRes.rows.length) throw new Error('Payout record not found');
    const payout = payoutRes.rows[0];
    if (payout.status === 'VOIDED') throw new Error('This payout was voided — its salary sheet is no longer valid');
    if (!payout.salary_sheet_url) throw new Error('No salary sheet PDF associated with this payout');
    if (!payout.mobile_number) throw new Error('Staff member has no mobile number');

    const paidAt = new Date(payout.paid_at);
    const salaryRes = await db.query(`SELECT to_char(COALESCE(salary_month, date_trunc('month', paid_at)::date), 'YYYY-MM') AS m FROM staff_payments_tracking WHERE staff_payment_id = $1`, [staffPaymentId]);
    const [salaryYear, salaryMonthNo] = salaryRes.rows[0].m.split('-').map(Number);
    const monthYear = { year: salaryYear, month: salaryMonthNo };
    const label = `${_MONTH_NAMES[monthYear.month - 1]} ${monthYear.year}`;
    const paymentDate = paidAt.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
    const lkrFmt = new Intl.NumberFormat('en-LK', { style: 'currency', currency: 'LKR', maximumFractionDigits: 2 });

    const params = [payout.staff_profile_id, monthYear.year, monthYear.month];
    const plainMonthFilter = `AND COALESCE(salary_month, date_trunc('month', created_at)::date) = make_date($2::int, $3::int, 1)`;

    const [breakdownRows, deductionsRes, advancesRes, bonusesRes] = await Promise.all([
        getSalaryBreakdown(db, payout.staff_profile_id, monthYear),
        db.query(`SELECT amount FROM transactions WHERE staff_profile_id = $1 AND category = 'STAFF_DEDUCTION' ${plainMonthFilter} ORDER BY created_at`, params),
        db.query(`SELECT amount FROM transactions WHERE staff_profile_id = $1 AND category = 'STAFF_ADVANCE' ${plainMonthFilter} ORDER BY created_at`, params),
        db.query(`SELECT amount FROM transactions WHERE staff_profile_id = $1 AND category = 'STAFF_BONUS' ${plainMonthFilter} ORDER BY created_at`, params),
    ]);

    const priorPayoutsRes = await db.query(`
        SELECT amount_paid FROM staff_payments_tracking
        WHERE staff_profile_id = $1
          AND COALESCE(salary_month, date_trunc('month', paid_at)::date) = make_date($2::int, $3::int, 1)
          AND staff_payment_id != $4
          AND status IS DISTINCT FROM 'VOIDED'
        ORDER BY paid_at
    `, [payout.staff_profile_id, monthYear.year, monthYear.month, staffPaymentId]);

    const [preSalary, preTxnRes, prePayRes] = await Promise.all([
        getSalaryEarnedBefore(db, payout.staff_profile_id, monthYear.year, monthYear.month),
        db.query(`
            SELECT
                COALESCE(SUM(CASE WHEN category = 'STAFF_BONUS'     THEN amount ELSE 0 END), 0) AS pre_bonuses,
                COALESCE(SUM(CASE WHEN category = 'STAFF_DEDUCTION' THEN amount ELSE 0 END), 0) AS pre_deductions,
                COALESCE(SUM(CASE WHEN category = 'STAFF_ADVANCE'   THEN amount ELSE 0 END), 0) AS pre_advances
            FROM transactions
            WHERE staff_profile_id = $1
              AND category IN ('STAFF_BONUS', 'STAFF_DEDUCTION', 'STAFF_ADVANCE')
              AND COALESCE(salary_month, date_trunc('month', created_at)::date) < make_date($2::int, $3::int, 1)
        `, [payout.staff_profile_id, monthYear.year, monthYear.month]),
        db.query(`
            SELECT COALESCE(SUM(amount_paid), 0) AS pre_payouts
            FROM staff_payments_tracking
            WHERE staff_profile_id = $1
              AND status IS DISTINCT FROM 'VOIDED'
              AND COALESCE(salary_month, date_trunc('month', paid_at)::date) < make_date($2::int, $3::int, 1)
        `, [payout.staff_profile_id, monthYear.year, monthYear.month]),
    ]);

    const pre = preTxnRes.rows[0];
    const previous_leftover = Math.round((parseFloat(preSalary) + parseFloat(pre.pre_bonuses) - parseFloat(pre.pre_deductions) - parseFloat(pre.pre_advances) - parseFloat(prePayRes.rows[0].pre_payouts)) * 100) / 100;
    const _grossTotal        = breakdownRows.reduce((s, r) => s + parseFloat(r.total_salary_earned || 0), 0);
    const _totalDeductions   = deductionsRes.rows.reduce((s, r) => s + parseFloat(r.amount || 0), 0);
    const _totalAdvances     = advancesRes.rows.reduce((s, r) => s + parseFloat(r.amount || 0), 0);
    const _totalPriorPayouts = priorPayoutsRes.rows.reduce((s, r) => s + parseFloat(r.amount_paid || 0), 0);
    const _totalBonuses      = bonusesRes.rows.reduce((s, r) => s + parseFloat(r.amount || 0), 0);
    const _netPayable        = (_grossTotal + _totalBonuses - _totalDeductions - _totalAdvances - _totalPriorPayouts) + previous_leftover;

    const formattedAmount     = lkrFmt.format(payout.amount_paid);
    const formattedNetPayable = lkrFmt.format(_netPayable);
    const methodLabel         = _METHOD_LABELS[payout.payment_method] || payout.payment_method || 'Bank Transfer';

    let anySent = false;

    try {
        await sendStaffSalarySheet(
            payout.mobile_number, payout.full_name, label,
            formattedNetPayable, formattedAmount, paymentDate,
            methodLabel, payout.reference_number || 'N/A', payout.salary_sheet_url
        );
        anySent = true;
    } catch (waErr) {
        const waMsg = waErr.response?.data?.error?.message ?? waErr.message;
        console.error(`[Salary Notification] WhatsApp failed for payout ${staffPaymentId}: ${waMsg}`);
    }

    try {
        await sendSms(
            payout.mobile_number,
            `VCare Nursing: Your ${label} salary of ${formattedAmount} has been paid via ${methodLabel}.${payout.reference_number ? ' Ref: ' + payout.reference_number + '.' : ''} Net payable was ${formattedNetPayable}. Check WhatsApp for your full salary sheet.`,
            'staff_salary_payout'
        );
        anySent = true;
    } catch (smsErr) {
        console.error(`[Salary Notification] SMS failed for payout ${staffPaymentId}:`, smsErr.message);
    }

    if (!anySent) throw new Error('Both WhatsApp and SMS failed — check server logs');

    await db.query(
        `UPDATE staff_payments_tracking SET notification_sent_at = NOW() WHERE staff_payment_id = $1`,
        [staffPaymentId]
    );
}

const getUploadedFileUrl = (files, fieldName) => (files && files[fieldName] && files[fieldName][0]) ? files[fieldName][0].location : null;

// Get staff member by ID
exports.getStaffByID = async (req, res) => {
    const { staff_id } = req.params;

    try {
        const query = `
            SELECT 
                sp.staff_profile_id,
                sp.full_name,
                sp.designation,
                sp.qualifications,
                sp.document_urls,
                sp.home_address,
                sp.location,
                sp.city_id,
                sp.gps_coordinates,
                sp.profile_picture_url,
                sp.current_status,
                sp.verification_status,
                sp.gender,
                sp.willing_to_live_in,
                sp.willing_to_stay_at_hospital,
                sp.can_dual_book,
                sp.date_of_birth,
                sp.experience_level,
                sp.doc_upload_token,
                ${STAFF_COMPLIANCE_SUMMARY_SQL} AS compliance_docs,
                sp.languages,
                sp.secondary_phone_numbers,
                sp.youtube_links,
                sp.created_at,
                sp.advance_threshold_amount,
                CAST(sp.average_rating AS FLOAT) as average_rating,
                sp.total_reviews,
                u.user_id,
                u.email,
                u.mobile_number,
                u.role,
                u.is_active,
                u.is_email_verified,
                u.created_at as user_created_at
            FROM staff_profiles sp
            JOIN users u ON sp.user_id = u.user_id
            WHERE sp.staff_profile_id = $1
        `;

        const result = await db.query(query, [staff_id]);

        if (result.rows.length === 0) {
            return res.status(404).json({ 
                status: 'error',
                message: 'Staff member not found' 
            });
        }

        res.status(200).json({
            status: 'success',
            data: result.rows[0]
        });

    } catch (error) {
        console.error('Get Staff by ID Error:', error);
        res.status(500).json({ 
            status: 'error',
            message: 'Server error while fetching staff member' 
        });
    }
};

// Get staff member by user_id
exports.getStaffByUserID = async (req, res) => {
    const { user_id } = req.params;

    try {
        const query = `
            SELECT 
                sp.staff_profile_id,
                sp.full_name,
                sp.qualifications,
                sp.document_urls,
                sp.home_address,
                sp.gps_coordinates,
                sp.profile_picture_url,
                sp.current_status,
                sp.verification_status,
                sp.gender,
                sp.advance_threshold_amount,
                sp.willing_to_live_in,
                sp.willing_to_stay_at_hospital,
                sp.can_dual_book,
                sp.date_of_birth,
                sp.experience_level,
                sp.doc_upload_token,
                ${STAFF_COMPLIANCE_SUMMARY_SQL} AS compliance_docs,
                sp.languages,
                sp.secondary_phone_numbers,
                sp.youtube_links,
                sp.location,
                sp.city_id,
                sp.nic_number,
                sp.portal_access_disabled,
                sp.created_at,
                u.user_id,
                u.email,
                u.mobile_number,
                u.role,
                u.is_active,
                u.is_email_verified,
                u.created_at as user_created_at
            FROM staff_profiles sp
            JOIN users u ON sp.user_id = u.user_id
            WHERE sp.user_id = $1
        `;

        const result = await db.query(query, [user_id]);

        if (result.rows.length === 0) {
            return res.status(404).json({
                status: 'error',
                message: 'Staff member not found'
            });
        }

        // Every staff-dashboard page loads the caller's own profile through this
        // endpoint, so it doubles as the "is my dashboard access disabled?" gate.
        // Admins looking up someone else's profile are unaffected.
        if (result.rows[0].portal_access_disabled && String(req.user?.user_id) === String(user_id)) {
            return res.status(403).json({
                code: 'STAFF_PORTAL_DISABLED',
                status: 'error',
                message: 'Your staff dashboard access has been disabled. Please contact admin.'
            });
        }

        res.status(200).json({
            status: 'success',
            data: result.rows[0]
        });

    } catch (error) {
        console.error('Get Staff by User ID Error:', error);
        res.status(500).json({ 
            status: 'error',
            message: 'Server error while fetching staff member' 
        });
    }
};

// Admin: Aggregate staff detail (profile + earnings + current/previous bookings + reviews + payout summary)
exports.getAdminStaffDetail = async (req, res) => {
    const { staff_profile_id } = req.params;

    try {
        // 1) Profile + user
        const profileQuery = `
            SELECT sp.*, u.user_id, u.email, u.mobile_number, u.role, u.is_active,
                   sa.agreement_sent_at,
                   ${STAFF_COMPLIANCE_SUMMARY_SQL} AS compliance_docs
            FROM staff_profiles sp
            JOIN users u ON sp.user_id = u.user_id
            LEFT JOIN LATERAL (
                SELECT agreement_sent_at FROM staff_applications
                WHERE mobile_number = u.mobile_number AND status = 'ACCEPTED'
                ORDER BY applied_at DESC LIMIT 1
            ) sa ON true
            WHERE sp.staff_profile_id = $1
        `;
        const profileRes = await db.query(profileQuery, [staff_profile_id]);
        if (profileRes.rows.length === 0) {
            return res.status(404).json({ status: 'error', message: 'Staff not found' });
        }
        const profile = profileRes.rows[0];

        // 2) Earnings summary
        const earnedTotal = await getSalaryEarnedTotal(db, staff_profile_id);

        const totalPaidRes = await db.query(`
            SELECT COALESCE(SUM(amount), 0) as total_paid_out
            FROM transactions
            WHERE staff_profile_id = $1 AND category = 'STAFF_SALARY_PAID' AND transaction_type = 'DEBIT' AND status = 'COMPLETED'
        `, [staff_profile_id]);

        const currentEarnings = parseFloat(profile.current_earnings || 0);
        const totalEarned = parseFloat(earnedTotal);
        const totalPaidOut = parseFloat(totalPaidRes.rows[0].total_paid_out || 0);
        const outstanding = currentEarnings; // current_earnings reflects unpaid balance

        // 3) Current active assignment / booking
        // pending_end (LATERAL): a scheduled-but-not-yet-executed COMPLETION/TERMINATION
        // on this booking — service_end_date stays NULL until the cron actually runs, so
        // without this the assignment looks open-ended even though it's due to wrap up.
        const currentAssignRes = await db.query(`
            SELECT bsa.*, b.booking_id, b.booking_code, b.status as booking_status, b.start_date, b.daily_rate as booking_daily_rate, b.client_id, b.patient_id,
                   NULLIF(CONCAT_WS(' ', NULLIF(c.honorific, ''), c.full_name), '') AS client_name, NULLIF(CONCAT_WS(' ', NULLIF(p.honorific, ''), p.full_name), '') as patient_name,
                   pending_end.effective_date as pending_end_date, pending_end.action_type as pending_end_action_type
            FROM booking_staff_assignments bsa
            LEFT JOIN bookings b ON bsa.booking_id = b.booking_id
            LEFT JOIN client_profiles c ON b.client_id = c.client_profile_id
            LEFT JOIN patient_profiles p ON b.patient_id = p.patient_id
            LEFT JOIN LATERAL (
                SELECT sa.effective_date, sa.action_type
                FROM scheduled_actions sa
                WHERE sa.booking_id = bsa.booking_id
                  AND sa.action_type IN ('COMPLETION', 'TERMINATION')
                  AND sa.status = 'SCHEDULED'
                ORDER BY sa.effective_date ASC
                LIMIT 1
            ) pending_end ON true
            WHERE bsa.staff_profile_id = $1 AND bsa.status = 'ACTIVE'
            ORDER BY bsa.service_start_date ASC
            LIMIT 1
        `, [staff_profile_id]);

        const current_assignment = currentAssignRes.rows[0] || null;

        // 4) Previous assignments / booking history (recent)
        const historyRes = await db.query(`
            SELECT bsa.assignment_id, bsa.booking_id, bsa.service_start_date, bsa.service_end_date, bsa.daily_rate, bsa.amount_allocated, bsa.status,
                   b.client_id, b.patient_id, b.status as booking_status, b.service_type, b.service_model,
                   NULLIF(CONCAT_WS(' ', NULLIF(c.honorific, ''), c.full_name), '') AS client_name, NULLIF(CONCAT_WS(' ', NULLIF(p.honorific, ''), p.full_name), '') as patient_name,
                   COALESCE(salary_totals.total_salary_paid, 0) as total_salary_paid
            FROM booking_staff_assignments bsa
            LEFT JOIN bookings b ON bsa.booking_id = b.booking_id
            LEFT JOIN client_profiles c ON b.client_id = c.client_profile_id
            LEFT JOIN patient_profiles p ON b.patient_id = p.patient_id
            LEFT JOIN (
                SELECT assignment_id, SUM(signed_amount) AS total_salary_paid
                FROM staff_salary_ledger
                WHERE status::text = 'COMPLETED' AND staff_profile_id = $1
                GROUP BY assignment_id
            ) salary_totals ON salary_totals.assignment_id = bsa.assignment_id
            WHERE bsa.staff_profile_id = $1
            ORDER BY bsa.service_start_date DESC
            LIMIT 20
        `, [staff_profile_id]);

        const booking_history = historyRes.rows;

        // 4b) Unique clients & patients stats + swap-out count
        const statsRes = await db.query(`
            SELECT
                COUNT(DISTINCT b.client_id) as unique_clients,
                COUNT(DISTINCT b.patient_id) as unique_patients,
                COUNT(bsa.assignment_id) as total_assignments
            FROM booking_staff_assignments bsa
            LEFT JOIN bookings b ON bsa.booking_id = b.booking_id
            WHERE bsa.staff_profile_id = $1
        `, [staff_profile_id]);

        const swapCountRes = await db.query(
            `SELECT COUNT(*) as swap_out_count FROM staff_swaps WHERE old_staff_id = $1`,
            [staff_profile_id]
        );

        const stats = {
            unique_clients: parseInt(statsRes.rows[0]?.unique_clients || 0),
            unique_patients: parseInt(statsRes.rows[0]?.unique_patients || 0),
            total_assignments: parseInt(statsRes.rows[0]?.total_assignments || 0),
            swap_out_count: parseInt(swapCountRes.rows[0]?.swap_out_count || 0),
        };

        // 5) Reviews summary & recent reviews
        const reviewsRes = await db.query(`
            SELECT sr.review_id, sr.rating, sr.review_text, sr.created_at, sr.client_profile_id, NULLIF(CONCAT_WS(' ', NULLIF(cp.honorific, ''), cp.full_name), '') AS client_name
            FROM staff_reviews sr
            LEFT JOIN client_profiles cp ON sr.client_profile_id = cp.client_profile_id
            WHERE sr.staff_profile_id = $1 AND sr.is_visible = true
              AND sr.approval_status = 'APPROVED' AND sr.deleted_at IS NULL
            ORDER BY sr.created_at DESC
            LIMIT 20
        `, [staff_profile_id]);

        const distributionRes = await db.query(`
            SELECT rating, COUNT(*) as count
            FROM staff_reviews
            WHERE staff_profile_id = $1 AND is_visible = true
              AND approval_status = 'APPROVED' AND deleted_at IS NULL
            GROUP BY rating
            ORDER BY rating DESC
        `, [staff_profile_id]);

        // 6) Payout summary (paid totals)
        const payoutsRes = await db.query(`
            SELECT COALESCE(SUM(amount),0) as total_payouts, COUNT(*) as payouts_count
            FROM transactions
            WHERE staff_profile_id = $1 AND category = 'STAFF_SALARY_PAID' AND transaction_type = 'DEBIT' AND status = 'COMPLETED'
        `, [staff_profile_id]);

        const payout_summary = payoutsRes.rows[0] || { total_payouts: 0, payouts_count: 0 };

        return res.status(200).json({
            status: 'success',
            data: {
                profile,
                earnings: {
                    current_earnings: currentEarnings,
                    total_earned: totalEarned,
                    total_paid_out: totalPaidOut,
                    outstanding: outstanding
                },
                stats,
                current_assignment,
                booking_history,
                reviews: {
                    recent: reviewsRes.rows,
                    distribution: distributionRes.rows
                },
                payout_summary
            }
        });

    } catch (error) {
        console.error('getAdminStaffDetail Error:', error);
        return res.status(500).json({ status: 'error', message: 'Server error while fetching admin staff detail' });
    }
};

// Earnings summary for admin/staff views
exports.getEarningsSummary = async (req, res) => {
    const { staff_profile_id } = req.params;

    try {
        const profileRes = await db.query(`SELECT current_earnings FROM staff_profiles WHERE staff_profile_id = $1`, [staff_profile_id]);
        if (profileRes.rows.length === 0) {
            return res.status(404).json({ status: 'error', message: 'Staff not found' });
        }

        const currentEarnings = parseFloat(profileRes.rows[0].current_earnings || 0);

        const earnedTotal = await getSalaryEarnedTotal(db, staff_profile_id);

        const totalPaidRes = await db.query(`
            SELECT COALESCE(SUM(amount),0) as total_paid_out
            FROM transactions
            WHERE staff_profile_id = $1 AND category = 'STAFF_SALARY_PAID' AND transaction_type = 'DEBIT' AND status = 'COMPLETED'
        `, [staff_profile_id]);

        const totalEarned = parseFloat(earnedTotal);
        const totalPaidOut = parseFloat(totalPaidRes.rows[0].total_paid_out || 0);
        const outstanding = currentEarnings;

        return res.status(200).json({
            status: 'success',
            data: {
                current_earnings: currentEarnings,
                total_earned: totalEarned,
                total_paid_out: totalPaidOut,
                outstanding_payable: outstanding
            }
        });

    } catch (error) {
        console.error('getEarningsSummary Error:', error);
        return res.status(500).json({ status: 'error', message: 'Server error while fetching earnings summary' });
    }
};

// Paginated earnings transactions (STAFF_SALARY and STAFF_SALARY_PAID)
exports.getEarningsTransactions = async (req, res) => {
    const { staff_profile_id } = req.params;
    const page = parseInt(req.query.page) || 1;
    const limit = parseInt(req.query.limit) || 20;
    const offset = (page - 1) * limit;

    try {
        const countRes = await db.query(`
            SELECT COUNT(*) as total_count
            FROM transactions
            WHERE staff_profile_id = $1 AND (category = 'STAFF_SALARY' OR category = 'STAFF_SALARY_PAID')
        `, [staff_profile_id]);

        const totalCount = parseInt(countRes.rows[0].total_count || 0);

        const dataRes = await db.query(`
            SELECT transaction_id, transaction_code, category, amount, transaction_type, payment_method, bank_account_id, reference_number, status, created_at, ${transactionEditColumns('')}
            FROM transactions
            WHERE staff_profile_id = $1 AND (category = 'STAFF_SALARY' OR category = 'STAFF_SALARY_PAID')
            ORDER BY created_at DESC
            LIMIT $2 OFFSET $3
        `, [staff_profile_id, limit, offset]);

        return res.status(200).json({
            status: 'success',
            data: dataRes.rows,
            pagination: {
                current_page: page,
                per_page: limit,
                total_count: totalCount,
                total_pages: Math.ceil(totalCount / limit)
            }
        });

    } catch (error) {
        console.error('getEarningsTransactions Error:', error);
        return res.status(500).json({ status: 'error', message: 'Server error while fetching earnings transactions' });
    }
};

// Get current active booking/assignment for a staff member
exports.getCurrentBooking = async (req, res) => {
    const { staff_profile_id } = req.params;

    try {
        const currentAssignRes = await db.query(`
            SELECT bsa.assignment_id, bsa.booking_id, bsa.assigned_on, bsa.service_start_date, bsa.service_end_date, bsa.daily_rate, bsa.amount_allocated, bsa.status,
                         b.booking_id as booking_id, b.booking_code, b.status as booking_status, b.start_date as booking_start_date, b.daily_rate as booking_daily_rate,
                         c.client_profile_id, NULLIF(CONCAT_WS(' ', NULLIF(c.honorific, ''), c.full_name), '') AS client_name,
                         p.patient_id, NULLIF(CONCAT_WS(' ', NULLIF(p.honorific, ''), p.full_name), '') as patient_name,
                         pending_end.effective_date as pending_end_date, pending_end.action_type as pending_end_action_type
            FROM booking_staff_assignments bsa
            LEFT JOIN bookings b ON bsa.booking_id = b.booking_id
            LEFT JOIN client_profiles c ON b.client_id = c.client_profile_id
            LEFT JOIN patient_profiles p ON b.patient_id = p.patient_id
            LEFT JOIN LATERAL (
                SELECT sa.effective_date, sa.action_type
                FROM scheduled_actions sa
                WHERE sa.booking_id = bsa.booking_id
                  AND sa.action_type IN ('COMPLETION', 'TERMINATION')
                  AND sa.status = 'SCHEDULED'
                ORDER BY sa.effective_date ASC
                LIMIT 1
            ) pending_end ON true
            WHERE bsa.staff_profile_id = $1 AND bsa.status = 'ACTIVE'
            ORDER BY bsa.assigned_on DESC
            LIMIT 1
        `, [staff_profile_id]);

        const current = currentAssignRes.rows[0] || null;
        return res.status(200).json({ status: 'success', data: current });

    } catch (error) {
        console.error('getCurrentBooking Error:', error);
        return res.status(500).json({ status: 'error', message: 'Server error while fetching current booking' });
    }
};

// Paginated booking history (assignment-centric) for a staff member
exports.getBookingHistory = async (req, res) => {
    const { staff_profile_id } = req.params;
    const page = parseInt(req.query.page) || 1;
    const limit = parseInt(req.query.limit) || 20;
    const status = req.query.status; // optional filter by assignment status
    const offset = (page - 1) * limit;

    try {
        // Count
        const countQuery = status ?
            `SELECT COUNT(*) as total_count FROM booking_staff_assignments WHERE staff_profile_id = $1 AND status = $2` :
            `SELECT COUNT(*) as total_count FROM booking_staff_assignments WHERE staff_profile_id = $1`;

        const countParams = status ? [staff_profile_id, status] : [staff_profile_id];
        const countRes = await db.query(countQuery, countParams);
        const totalCount = parseInt(countRes.rows[0].total_count || 0);

        // Data query with salary totals per booking
        const dataQuery = `
            SELECT bsa.assignment_id, bsa.booking_id, bsa.service_start_date, bsa.service_end_date, bsa.daily_rate, bsa.amount_allocated, bsa.status,
                         b.booking_code, b.client_id, b.status as booking_status, b.service_type, b.service_model,
                         NULLIF(CONCAT_WS(' ', NULLIF(c.honorific, ''), c.full_name), '') AS client_name, NULLIF(CONCAT_WS(' ', NULLIF(p.honorific, ''), p.full_name), '') as patient_name,
                         COALESCE(salary_totals.total_salary, 0) as total_salary
            FROM booking_staff_assignments bsa
            LEFT JOIN bookings b ON bsa.booking_id = b.booking_id
            LEFT JOIN client_profiles c ON b.client_id = c.client_profile_id
            LEFT JOIN patient_profiles p ON b.patient_id = p.patient_id
            LEFT JOIN (
                SELECT assignment_id, SUM(signed_amount) AS total_salary
                FROM staff_salary_ledger
                WHERE status::text = 'COMPLETED' AND staff_profile_id = $1
                GROUP BY assignment_id
            ) salary_totals ON salary_totals.assignment_id = bsa.assignment_id
            WHERE bsa.staff_profile_id = $1
            ${status ? "AND bsa.status = $2" : ''}
            ORDER BY bsa.service_start_date DESC
            LIMIT $${status ? 3 : 2} OFFSET $${status ? 4 : 3}
        `;

        const dataParams = status ? [staff_profile_id, status, limit, offset] : [staff_profile_id, limit, offset];

        const dataRes = await db.query(dataQuery, dataParams);

        return res.status(200).json({
            status: 'success',
            data: dataRes.rows,
            pagination: {
                current_page: page,
                per_page: limit,
                total_count: totalCount,
                total_pages: Math.ceil(totalCount / limit)
            }
        });

    } catch (error) {
        console.error('getBookingHistory Error:', error);
        return res.status(500).json({ status: 'error', message: 'Server error while fetching booking history' });
    }
};

// Batched schedule lookup for staff-picker UIs: given a set of staff_profile_ids,
// returns each one's current + future commitments (status ACTIVE or SCHEDULED) so an
// admin assigning/swapping/reassigning staff can see at a glance whether the person
// they're about to pick is already busy on another booking around the same dates.
exports.getStaffSchedules = async (req, res) => {
    // Accepts either a JSON body { ids: [...] } (POST, preferred — no URL-length
    // limit) or a legacy ?ids=a,b,c query string, for any caller not yet updated.
    const idsInput = Array.isArray(req.body?.ids) ? req.body.ids : req.query.ids;
    if (!idsInput) return res.status(200).json({ status: 'success', data: {} });

    const ids = (Array.isArray(idsInput) ? idsInput : String(idsInput).split(','))
        .map((s) => String(s).trim())
        .filter(Boolean);
    if (ids.length === 0) return res.status(200).json({ status: 'success', data: {} });

    try {
        const result = await db.query(`
            SELECT bsa.staff_profile_id, bsa.booking_id, bsa.status,
                   bsa.service_start_date,
                   COALESCE(bsa.service_end_date, sa.effective_date) AS service_end_date,
                   b.booking_code, b.service_model,
                   NULLIF(CONCAT_WS(' ', NULLIF(c.honorific, ''), c.full_name), '') AS client_name, b.client_id, b.patient_id, NULLIF(CONCAT_WS(' ', NULLIF(p.honorific, ''), p.full_name), '') AS patient_name,
                   s.shift_number, s.label AS shift_label
            FROM booking_staff_assignments bsa
            JOIN bookings b ON bsa.booking_id = b.booking_id
            LEFT JOIN client_profiles c ON b.client_id = c.client_profile_id
            LEFT JOIN patient_profiles p ON b.patient_id = p.patient_id
            LEFT JOIN booking_shift_slots s ON bsa.shift_slot_id = s.shift_slot_id
            LEFT JOIN LATERAL (
                SELECT effective_date FROM scheduled_actions
                WHERE booking_id = bsa.booking_id
                  AND action_type IN ('TERMINATION', 'COMPLETION')
                  AND status = 'SCHEDULED'
                ORDER BY effective_date ASC
                LIMIT 1
            ) sa ON bsa.service_end_date IS NULL
            WHERE bsa.staff_profile_id = ANY($1::uuid[])
              AND bsa.status IN ('ACTIVE', 'SCHEDULED')
            ORDER BY bsa.staff_profile_id, bsa.service_start_date ASC
        `, [ids]);

        const byStaff = {};
        for (const id of ids) byStaff[id] = [];
        for (const row of result.rows) {
            (byStaff[row.staff_profile_id] ||= []).push(row);
        }

        return res.status(200).json({ status: 'success', data: byStaff });
    } catch (error) {
        console.error('getStaffSchedules Error:', error);
        return res.status(500).json({ status: 'error', message: 'Server error while fetching staff schedules' });
    }
};

// Future-dated assignments (status = 'SCHEDULED') for a staff member — bookings/shifts
// this staff member is queued to start on a future date but hasn't begun yet. Each row
// carries the matching scheduled_actions.action_id (if still open) so the admin can
// cancel the future assignment directly from the staff profile.
exports.getFutureBookings = async (req, res) => {
    const { staff_profile_id } = req.params;

    try {
        const dataRes = await db.query(`
            SELECT bsa.assignment_id, bsa.booking_id, bsa.assigned_on, bsa.service_start_date, bsa.daily_rate, bsa.amount_allocated, bsa.status,
                   b.booking_code, b.status as booking_status, b.service_type, b.service_model,
                   NULLIF(CONCAT_WS(' ', NULLIF(c.honorific, ''), c.full_name), '') AS client_name, b.client_id, b.patient_id, NULLIF(CONCAT_WS(' ', NULLIF(p.honorific, ''), p.full_name), '') as patient_name,
                   s.shift_number, s.label as shift_label, s.start_time as shift_start_time,
                   sa.action_id
            FROM booking_staff_assignments bsa
            LEFT JOIN bookings b ON bsa.booking_id = b.booking_id
            LEFT JOIN client_profiles c ON b.client_id = c.client_profile_id
            LEFT JOIN patient_profiles p ON b.patient_id = p.patient_id
            LEFT JOIN booking_shift_slots s ON bsa.shift_slot_id = s.shift_slot_id
            LEFT JOIN scheduled_actions sa ON sa.action_type = 'ASSIGNMENT_START' AND sa.status = 'SCHEDULED'
                AND (sa.payload->>'assignment_id')::uuid = bsa.assignment_id
            WHERE bsa.staff_profile_id = $1 AND bsa.status = 'SCHEDULED'
            ORDER BY bsa.service_start_date ASC
        `, [staff_profile_id]);

        return res.status(200).json({ status: 'success', data: dataRes.rows });

    } catch (error) {
        console.error('getFutureBookings Error:', error);
        return res.status(500).json({ status: 'error', message: 'Server error while fetching future bookings' });
    }
};

// Full assignment span + daily attendance history for the staff calendar view.
// Unlike getBookingHistory (paginated, recent-first), this returns everything
// needed to render a continuous past/future calendar: every assignment this
// staff member has ever had (so future-dated/ongoing assignments show as
// "scheduled"), and every staff_daily_attendance row (so each day can be
// marked paid/pending/skipped with who decided it).
exports.getAttendanceCalendar = async (req, res) => {
    const { staff_profile_id } = req.params;

    try {
        if (!(await _canAccessStaffRecord(req, staff_profile_id, 'VIEW_USER_MANAGEMENT'))) {
            return res.status(403).json({ status: 'error', message: 'Not authorized to view this attendance calendar' });
        }

        // This endpoint also serves staff their own calendar, so client billing is only
        // included for callers who may already see it on the booking pages.
        const canSeeClientBilling = await userHasPermission(req.user, 'VIEW_BOOKINGS');

        const [assignmentsRes, attendanceRes, reschedulesRes, pendingResumptionsRes, clientInvoicesRes] = await Promise.all([
            db.query(`
                SELECT
                    bsa.assignment_id, bsa.booking_id, bsa.service_start_date, bsa.service_end_date,
                    bsa.daily_rate, bsa.status as assignment_status, bsa.shift_slot_id, bsa.reschedule_id,
                    ss.shift_number, ss.label as shift_label, ss.start_time as shift_start_time,
                    b.booking_code, b.status as booking_status, b.service_type, b.service_model,
                    NULLIF(CONCAT_WS(' ', NULLIF(c.honorific, ''), c.full_name), '') AS client_name, b.client_id, b.patient_id, NULLIF(CONCAT_WS(' ', NULLIF(p.honorific, ''), p.full_name), '') as patient_name,
                    pending_end.effective_date as pending_end_date, pending_end.action_type as pending_end_action_type,
                    CASE WHEN $2::boolean THEN b.daily_rate END AS client_daily_rate,
                    CASE WHEN $2::boolean THEN b.shift_rate END AS client_shift_rate
                FROM booking_staff_assignments bsa
                LEFT JOIN bookings b ON bsa.booking_id = b.booking_id
                LEFT JOIN client_profiles c ON b.client_id = c.client_profile_id
                LEFT JOIN patient_profiles p ON b.patient_id = p.patient_id
                LEFT JOIN booking_shift_slots ss ON bsa.shift_slot_id = ss.shift_slot_id
                LEFT JOIN LATERAL (
                    SELECT sa.effective_date, sa.action_type
                    FROM scheduled_actions sa
                    WHERE sa.booking_id = bsa.booking_id
                      AND sa.action_type IN ('COMPLETION', 'TERMINATION')
                      AND sa.status = 'SCHEDULED'
                    ORDER BY sa.effective_date ASC
                    LIMIT 1
                ) pending_end ON true
                WHERE bsa.staff_profile_id = $1
                ORDER BY bsa.service_start_date ASC
            `, [staff_profile_id, canSeeClientBilling]),
            db.query(`
                SELECT
                    attendance_id, booking_id, assignment_id, service_date::text as service_date,
                    in_time, out_time, hours_served, entry_mode, salary_status, salary_amount,
                    decided_by_name, decided_at, notes, shift_slot_id, reschedule_id, corrected_at
                FROM staff_daily_attendance
                WHERE staff_profile_id = $1
                ORDER BY service_date ASC
            `, [staff_profile_id]),
            db.query(`
                -- EXISTS (not JOIN) so a staff member with several assignments on the same
                -- booking doesn't get each reschedule once per assignment. assignment_id is
                -- the makeup's assignment — the calendar needs it to place the makeup shift.
                SELECT r.reschedule_id, r.booking_id, r.shift_slot_id, r.assignment_id,
                       r.original_date::text AS original_date, r.new_date::text AS new_date, r.new_start_time::text AS new_start_time
                FROM shift_reschedules r
                WHERE r.status = 'ACTIVE'
                  AND EXISTS (
                    SELECT 1 FROM booking_staff_assignments bsa
                    WHERE bsa.booking_id = r.booking_id AND bsa.staff_profile_id = $1
                  )
            `, [staff_profile_id]),
            // Bookings currently PAUSED (not yet resumed) with a fixed target resume date,
            // where this staff member was the one whose assignment closed exactly on the
            // pause date — i.e. they're expected back on this booking from that date, same
            // "projected" treatment CareTimeline gives the booking side of a pending resume.
            // scheduled_end_date (if any) caps how far the projection should be trusted.
            db.query(`
                SELECT
                    bp.booking_id, bp.resume_date::text as resume_date, bp.paused_date::text as paused_date,
                    b.booking_code, NULLIF(CONCAT_WS(' ', NULLIF(c.honorific, ''), c.full_name), '') AS client_name, NULLIF(CONCAT_WS(' ', NULLIF(p.honorific, ''), p.full_name), '') as patient_name,
                    CASE WHEN $2::boolean THEN
                        CASE WHEN b.service_model = 'SHIFT_BASED' THEN b.shift_rate ELSE b.daily_rate END
                    END AS client_daily_rate,
                    -- Staff pay rate from the assignment that closed on the pause date —
                    -- NOT bookings.daily_rate, which is the client billing rate.
                    (SELECT bsa.daily_rate FROM booking_staff_assignments bsa
                     WHERE bsa.booking_id = bp.booking_id AND bsa.staff_profile_id = $1
                       AND bsa.service_end_date::date = bp.paused_date::date
                     ORDER BY bsa.service_start_date DESC LIMIT 1
                    ) as daily_rate,
                    (SELECT MIN(sa.effective_date)::text FROM scheduled_actions sa
                     WHERE sa.booking_id = bp.booking_id AND sa.action_type IN ('COMPLETION', 'TERMINATION') AND sa.status = 'SCHEDULED'
                    ) as scheduled_end_date
                FROM booking_pauses bp
                JOIN bookings b ON b.booking_id = bp.booking_id
                LEFT JOIN client_profiles c ON b.client_id = c.client_profile_id
                LEFT JOIN patient_profiles p ON b.patient_id = p.patient_id
                WHERE bp.resumed_at IS NULL
                  AND bp.resume_date IS NOT NULL
                  AND EXISTS (
                    SELECT 1 FROM booking_staff_assignments bsa
                    WHERE bsa.booking_id = bp.booking_id
                      AND bsa.staff_profile_id = $1
                      AND bsa.service_end_date::date = bp.paused_date::date
                  )
            `, [staff_profile_id, canSeeClientBilling]),
            canSeeClientBilling
                ? db.query(`
                    SELECT daily_invoice_id, booking_id, service_date::text AS service_date, status, amount,
                           shift_slot_id, assignment_id, reschedule_id, corrected_at, is_additional
                    FROM booking_daily_invoices
                    WHERE booking_id IN (
                        SELECT booking_id FROM booking_staff_assignments WHERE staff_profile_id = $1
                    )
                `, [staff_profile_id])
                : null
        ]);

        return res.status(200).json({
            status: 'success',
            data: {
                assignments: assignmentsRes.rows,
                attendance: attendanceRes.rows,
                reschedules: reschedulesRes.rows,
                pending_resumptions: pendingResumptionsRes.rows,
                ...(clientInvoicesRes && { client_invoices: clientInvoicesRes.rows })
            }
        });
    } catch (error) {
        console.error('getAttendanceCalendar Error:', error);
        return res.status(500).json({ status: 'error', message: 'Server error while fetching attendance calendar' });
    }
};

// Paginated payouts history for a staff member
exports.getPayouts = async (req, res) => {
    const { staff_profile_id } = req.params;
    const page = parseInt(req.query.page) || 1;
    const limit = parseInt(req.query.limit) || 20;
    const status = req.query.status;
    const offset = (page - 1) * limit;

    try {
        const countQuery = status ? 
            `SELECT COUNT(*) as total_count FROM staff_payments_tracking WHERE staff_profile_id = $1 AND status = $2` :
            `SELECT COUNT(*) as total_count FROM staff_payments_tracking WHERE staff_profile_id = $1`;

        const countParams = status ? [staff_profile_id, status] : [staff_profile_id];
        const countRes = await db.query(countQuery, countParams);
        const totalCount = parseInt(countRes.rows[0].total_count || 0);

        const dataQuery = `
            SELECT spt.staff_payment_id, spt.transaction_id, spt.amount_paid, spt.payment_method, spt.reference_number, spt.notes,
                         spt.paid_by, u.email as paid_by_email, u.mobile_number as paid_by_mobile,
                         COALESCE(ist.full_name, psp.full_name) as paid_by_name,
                         spt.company_bank_account_id, ba.account_nickname as company_account_name,
                         spt.staff_bank_account_id, spt.paid_at, spt.status, spt.created_at,
                         spt.voided_at, spt.voided_by_name, spt.void_reason,
                         spt.original_amount, spt.edited_at, spt.edited_by_name, spt.edit_reason, spt.edit_count,
                         spt.period_from::text AS period_from, spt.period_to::text AS period_to, to_char(spt.salary_month, 'YYYY-MM') AS salary_month,
                         (SELECT COUNT(*)::int FROM staff_daily_attendance sda WHERE sda.paid_out_payout_id = spt.staff_payment_id) AS day_count
            FROM staff_payments_tracking spt
            LEFT JOIN users u ON spt.paid_by = u.user_id
            LEFT JOIN internal_staff ist ON ist.user_id = spt.paid_by
            LEFT JOIN staff_profiles psp ON psp.user_id = spt.paid_by
            LEFT JOIN bank_accounts ba ON spt.company_bank_account_id = ba.account_id
            WHERE spt.staff_profile_id = $1
            ${status ? 'AND spt.status = $2' : ''}
            ORDER BY spt.paid_at DESC
            LIMIT $${status ? 3 : 2} OFFSET $${status ? 4 : 3}
        `;

        const dataParams = status ? [staff_profile_id, status, limit, offset] : [staff_profile_id, limit, offset];
        const dataRes = await db.query(dataQuery, dataParams);

        return res.status(200).json({
            status: 'success',
            data: dataRes.rows,
            pagination: {
                current_page: page,
                per_page: limit,
                total_count: totalCount,
                total_pages: Math.ceil(totalCount / limit)
            }
        });

    } catch (error) {
        console.error('getPayouts Error:', error);
        return res.status(500).json({ status: 'error', message: 'Server error while fetching payouts' });
    }
};

// Payouts summary: all-time paid, paid this month, outstanding
exports.getPayoutsSummary = async (req, res) => {
    const { staff_profile_id } = req.params;

    try {
        const allTimeRes = await db.query(`
            SELECT COALESCE(SUM(amount_paid),0) as all_time_paid, COALESCE(COUNT(*),0) as payouts_count
            FROM staff_payments_tracking
            WHERE staff_profile_id = $1 AND status = 'COMPLETED'
        `, [staff_profile_id]);

        const monthRes = await db.query(`
            SELECT COALESCE(SUM(amount_paid),0) as paid_this_month
            FROM staff_payments_tracking
            WHERE staff_profile_id = $1 AND status = 'COMPLETED' AND paid_at >= date_trunc('month', now())
        `, [staff_profile_id]);

        const earningsRes = await db.query(`SELECT COALESCE(current_earnings,0) as current_earnings FROM staff_profiles WHERE staff_profile_id = $1`, [staff_profile_id]);
        if (earningsRes.rows.length === 0) {
            return res.status(404).json({ status: 'error', message: 'Staff not found' });
        }

        const all_time_paid = parseFloat(allTimeRes.rows[0].all_time_paid || 0);
        const payouts_count = parseInt(allTimeRes.rows[0].payouts_count || 0);
        const paid_this_month = parseFloat(monthRes.rows[0].paid_this_month || 0);
        const current_earnings = parseFloat(earningsRes.rows[0].current_earnings || 0);

        return res.status(200).json({
            status: 'success',
            data: {
                all_time_paid,
                paid_this_month,
                payouts_count,
                outstanding: current_earnings
            }
        });

    } catch (error) {
        console.error('getPayoutsSummary Error:', error);
        return res.status(500).json({ status: 'error', message: 'Server error while fetching payouts summary' });
    }
};

// GET /staff/salaries/ceft-export?from&to&remarks&sender_mobile — rows for the bank's bulk file.
// No dates = all time. Read-only: no payout is recorded.
exports.getStaffCeftExport = async (req, res) => {
    const { from, to, remarks, sender_mobile } = req.query;
    const isDay = (s) => /^\d{4}-\d{2}-\d{2}$/.test(String(s)) && !Number.isNaN(Date.parse(`${s}T00:00:00Z`));
    if ((from || to) && !(isDay(from) && isDay(to) && from <= to)) {
        return res.status(400).json({ status: 'error', message: 'Give both a start and an end date, start first' });
    }
    try {
        const data = await buildCeftExport(db, { from: from || null, to: to || null, remarks, senderMobile: sender_mobile });
        try {
            const actorNameRes = await db.query('SELECT full_name FROM staff_profiles WHERE user_id = $1', [req.user.user_id]);
            const actorRole = Array.isArray(req.user?.role) ? req.user.role[0] : req.user?.role;
            await logActivity({
                actorUserId: req.user.user_id,
                actorName: actorNameRes.rows[0]?.full_name || 'Admin',
                actorRole: String(actorRole).replace(/\{|\}/g, '').split(',')[0].trim(),
                actionType: 'STAFF_CEFT_FILE_EXPORTED',
                entityType: 'STAFF_PAYOUT',
                entityId: from ? `${from}_${to}` : 'ALL_TIME',
                details: { from: from || null, to: to || null, ready: data.ready.length, skipped: data.skipped.length },
            });
        } catch (logErr) {
            console.error('Activity log failed (getStaffCeftExport):', logErr.message);
        }
        return res.status(200).json({ status: 'success', data });
    } catch (error) {
        console.error('getStaffCeftExport Error:', error);
        return res.status(500).json({ status: 'error', message: 'Server error building the bank file' });
    }
};

// --- Staff bank account management ---
// List staff bank accounts
exports.getStaffBankAccounts = async (req, res) => {
    const { staff_profile_id } = req.params;
    try {
        if (!(await _canAccessStaffRecord(req, staff_profile_id, 'VIEW_USER_MANAGEMENT'))) {
            return res.status(403).json({ status: 'error', message: 'Not authorized to view this staff member\'s bank accounts' });
        }
        const resDb = await db.query(
            `SELECT * FROM staff_bank_accounts WHERE staff_profile_id = $1 AND is_active = true ORDER BY created_at DESC`,
            [staff_profile_id]
        );
        return res.status(200).json({ status: 'success', data: resDb.rows });
    } catch (error) {
        console.error('getStaffBankAccounts Error:', error);
        return res.status(500).json({ status: 'error', message: 'Server error fetching staff bank accounts' });
    }
};

// Create a staff bank account (owner or admin)
exports.createStaffBankAccount = async (req, res) => {
    const { staff_profile_id } = req.params;
    const { account_holder_name, bank_name, branch_name, branch_code, account_number, currency } = req.body;

    if (!account_holder_name || !bank_name || !account_number) {
        return res.status(400).json({ status: 'error', message: 'Missing required bank account fields' });
    }
    if (branch_code && !/^\d{3}$/.test(String(branch_code).trim())) {
        return res.status(400).json({ status: 'error', message: 'Branch code must be exactly 3 digits' });
    }

    try {
        if (!(await _canAccessStaffRecord(req, staff_profile_id, 'STAFF_ADD_BANK_ACCOUNT'))) {
            return res.status(403).json({ status: 'error', message: 'Not authorized to add a bank account for this staff member' });
        }
        const staffRes = await db.query('SELECT user_id FROM staff_profiles WHERE staff_profile_id = $1', [staff_profile_id]);
        if (staffRes.rows.length === 0) return res.status(404).json({ status: 'error', message: 'Staff not found' });

        const insertRes = await db.query(
            `INSERT INTO staff_bank_accounts (staff_profile_id, account_holder_name, bank_name, branch_name, account_number, currency, is_verified, is_active, branch_code)
             VALUES ($1,$2,$3,$4,$5,$6,false,true,$7) RETURNING *`,
            [staff_profile_id, account_holder_name, bank_name, branch_name || null, account_number, currency || 'LKR', String(branch_code || '').trim() || null]
        );

        try {
            const actorNameRes = await db.query('SELECT full_name FROM staff_profiles WHERE user_id = $1', [req.user.user_id]);
            const actorName = actorNameRes.rows[0]?.full_name || 'Admin';
            const actorRole = Array.isArray(req.user?.role) ? req.user.role[0] : req.user?.role;
            await logActivity({
                actorUserId: req.user.user_id,
                actorName,
                actorRole: typeof actorRole === 'string' ? actorRole.replace(/\{|\}/g, '').split(',')[0].trim() : String(actorRole),
                actionType: 'STAFF_BANK_ACCOUNT_CREATED',
                entityType: 'STAFF_BANK_ACCOUNT',
                entityId: String(insertRes.rows[0].staff_bank_account_id),
                details: { staff_profile_id, bank_name, account_holder_name },
            });
        } catch (logErr) {
            console.error('Activity log failed (createStaffBankAccount):', logErr.message);
        }

        return res.status(201).json({ status: 'success', data: insertRes.rows[0] });

    } catch (error) {
        console.error('createStaffBankAccount Error:', error);
        return res.status(500).json({ status: 'error', message: 'Server error creating bank account' });
    }
};

// Update a staff bank account (owner or admin)
exports.updateStaffBankAccount = async (req, res) => {
    const { staff_profile_id, staff_bank_account_id } = req.params;
    const { account_holder_name, bank_name, branch_name, branch_code, account_number, currency, is_verified, is_active } = req.body;

    if (branch_code && !/^\d{3}$/.test(String(branch_code).trim())) {
        return res.status(400).json({ status: 'error', message: 'Branch code must be exactly 3 digits' });
    }

    try {
        if (!(await _canAccessStaffRecord(req, staff_profile_id, 'STAFF_EDIT_BANK_ACCOUNT'))) {
            return res.status(403).json({ status: 'error', message: 'Not authorized to edit this staff member\'s bank account' });
        }

        const acctRes = await db.query('SELECT staff_profile_id FROM staff_bank_accounts WHERE staff_bank_account_id = $1', [staff_bank_account_id]);
        if (acctRes.rows.length === 0) return res.status(404).json({ status: 'error', message: 'Bank account not found' });

        // confirm it belongs to the provided staff_profile_id
        if (acctRes.rows[0].staff_profile_id !== staff_profile_id) {
            return res.status(400).json({ status: 'error', message: 'Bank account does not belong to the specified staff' });
        }

        const updateQuery = `
            UPDATE staff_bank_accounts SET
                account_holder_name = COALESCE($1, account_holder_name),
                bank_name = COALESCE($2, bank_name),
                branch_name = COALESCE($3, branch_name),
                account_number = COALESCE($4, account_number),
                currency = COALESCE($5, currency),
                is_verified = COALESCE($6, is_verified),
                is_active = COALESCE($7, is_active),
                branch_code = NULLIF(COALESCE($9, branch_code), '')
            WHERE staff_bank_account_id = $8
            RETURNING *
        `;

        const updateRes = await db.query(updateQuery, [account_holder_name, bank_name, branch_name, account_number, currency, is_verified, is_active, staff_bank_account_id, branch_code == null ? null : String(branch_code).trim()]);

        try {
            const actorNameRes = await db.query('SELECT full_name FROM staff_profiles WHERE user_id = $1', [req.user.user_id]);
            const actorName = actorNameRes.rows[0]?.full_name || 'Admin';
            const actorRole = Array.isArray(req.user?.role) ? req.user.role[0] : req.user?.role;
            await logActivity({
                actorUserId: req.user.user_id,
                actorName,
                actorRole: typeof actorRole === 'string' ? actorRole.replace(/\{|\}/g, '').split(',')[0].trim() : String(actorRole),
                actionType: 'STAFF_BANK_ACCOUNT_UPDATED',
                entityType: 'STAFF_BANK_ACCOUNT',
                entityId: String(staff_bank_account_id),
                details: { staff_profile_id, bank_name, account_holder_name },
            });
        } catch (logErr) {
            console.error('Activity log failed (updateStaffBankAccount):', logErr.message);
        }

        return res.status(200).json({ status: 'success', data: updateRes.rows[0] });

    } catch (error) {
        console.error('updateStaffBankAccount Error:', error);
        return res.status(500).json({ status: 'error', message: 'Server error updating bank account' });
    }
};

// Soft-delete a staff bank account (owner or admin)
exports.deleteStaffBankAccount = async (req, res) => {
    const { staff_profile_id, staff_bank_account_id } = req.params;

    try {
        if (!(await _canAccessStaffRecord(req, staff_profile_id, 'STAFF_DELETE_BANK_ACCOUNT'))) {
            return res.status(403).json({ status: 'error', message: 'Not authorized to delete this staff member\'s bank account' });
        }

        const acctRes = await db.query('SELECT staff_profile_id FROM staff_bank_accounts WHERE staff_bank_account_id = $1', [staff_bank_account_id]);
        if (acctRes.rows.length === 0) return res.status(404).json({ status: 'error', message: 'Bank account not found' });
        if (acctRes.rows[0].staff_profile_id !== staff_profile_id) {
            return res.status(400).json({ status: 'error', message: 'Bank account does not belong to the specified staff' });
        }

        await db.query('UPDATE staff_bank_accounts SET is_active = false WHERE staff_bank_account_id = $1', [staff_bank_account_id]);

        try {
            const actorNameRes = await db.query('SELECT full_name FROM staff_profiles WHERE user_id = $1', [req.user.user_id]);
            const actorName = actorNameRes.rows[0]?.full_name || 'Admin';
            const actorRole = Array.isArray(req.user?.role) ? req.user.role[0] : req.user?.role;
            await logActivity({
                actorUserId: req.user.user_id,
                actorName,
                actorRole: typeof actorRole === 'string' ? actorRole.replace(/\{|\}/g, '').split(',')[0].trim() : String(actorRole),
                actionType: 'STAFF_BANK_ACCOUNT_DELETED',
                entityType: 'STAFF_BANK_ACCOUNT',
                entityId: String(staff_bank_account_id),
                details: { staff_profile_id },
            });
        } catch (logErr) {
            console.error('Activity log failed (deleteStaffBankAccount):', logErr.message);
        }

        return res.status(200).json({ status: 'success', message: 'Bank account deactivated' });

    } catch (error) {
        console.error('deleteStaffBankAccount Error:', error);
        return res.status(500).json({ status: 'error', message: 'Server error deleting bank account' });
    }
};

// Soft deactivate a staff account by disabling the linked user and marking the staff unavailable
exports.deactivateStaffAccount = async (req, res) => {
    const { staff_profile_id } = req.params;
    const client = await db.pool.connect();

    try {
        await client.query('BEGIN');

        const staffRes = await client.query(
            'SELECT user_id, is_active FROM staff_profiles WHERE staff_profile_id = $1 FOR UPDATE',
            [staff_profile_id]
        );

        if (staffRes.rows.length === 0) {
            await client.query('ROLLBACK');
            return res.status(404).json({ status: 'error', message: 'Staff not found' });
        }

        const userId = staffRes.rows[0].user_id;

        await client.query(
            'UPDATE users SET is_active = false WHERE user_id = $1',
            [userId]
        );

        const updateRes = await client.query(
            `UPDATE staff_profiles
             SET current_status = 'UNAVAILABLE'
             WHERE staff_profile_id = $1
             RETURNING staff_profile_id, full_name, current_status, is_active`,
            [staff_profile_id]
        );

        await client.query('COMMIT');

        try {
            const actorNameRes = await db.query('SELECT full_name FROM staff_profiles WHERE user_id = $1', [req.user.user_id]);
            const actorName = actorNameRes.rows[0]?.full_name || 'Admin';
            const actorRole = Array.isArray(req.user?.role) ? req.user.role[0] : req.user?.role;
            await logActivity({
                actorUserId: req.user.user_id,
                actorName,
                actorRole: typeof actorRole === 'string' ? actorRole.replace(/\{|\}/g, '').split(',')[0].trim() : String(actorRole),
                actionType: 'STAFF_ACCOUNT_DEACTIVATED',
                entityType: 'STAFF',
                entityId: String(staff_profile_id),
                details: { staff_name: updateRes.rows[0].full_name },
            });
        } catch (logErr) {
            console.error('Activity log failed (deactivateStaffAccount):', logErr.message);
        }

        return res.status(200).json({
            status: 'success',
            message: 'Staff account deactivated successfully',
            data: updateRes.rows[0]
        });
    } catch (error) {
        try { await client.query('ROLLBACK'); } catch (rollbackError) { /* ignore */ }
        console.error('deactivateStaffAccount Error:', error);
        return res.status(500).json({ status: 'error', message: 'Server error while deactivating staff account' });
    } finally {
        client.release();
    }
};

// Reactivate a staff account by enabling the linked user and restoring availability
exports.reactivateStaffAccount = async (req, res) => {
    const { staff_profile_id } = req.params;
    const client = await db.pool.connect();

    try {
        await client.query('BEGIN');

        const staffRes = await client.query(
            'SELECT user_id FROM staff_profiles WHERE staff_profile_id = $1 FOR UPDATE',
            [staff_profile_id]
        );

        if (staffRes.rows.length === 0) {
            await client.query('ROLLBACK');
            return res.status(404).json({ status: 'error', message: 'Staff not found' });
        }

        const userId = staffRes.rows[0].user_id;

        await client.query(
            'UPDATE users SET is_active = true WHERE user_id = $1',
            [userId]
        );

        const updateRes = await client.query(
            `UPDATE staff_profiles
             SET current_status = 'AVAILABLE'
             WHERE staff_profile_id = $1
             RETURNING staff_profile_id, full_name, current_status, is_active`,
            [staff_profile_id]
        );

        await client.query('COMMIT');

        try {
            const actorNameRes = await db.query('SELECT full_name FROM staff_profiles WHERE user_id = $1', [req.user.user_id]);
            const actorName = actorNameRes.rows[0]?.full_name || 'Admin';
            const actorRole = Array.isArray(req.user?.role) ? req.user.role[0] : req.user?.role;
            await logActivity({
                actorUserId: req.user.user_id,
                actorName,
                actorRole: typeof actorRole === 'string' ? actorRole.replace(/\{|\}/g, '').split(',')[0].trim() : String(actorRole),
                actionType: 'STAFF_ACCOUNT_REACTIVATED',
                entityType: 'STAFF',
                entityId: String(staff_profile_id),
                details: { staff_name: updateRes.rows[0].full_name },
            });
        } catch (logErr) {
            console.error('Activity log failed (reactivateStaffAccount):', logErr.message);
        }

        return res.status(200).json({
            status: 'success',
            message: 'Staff account reactivated successfully',
            data: updateRes.rows[0]
        });
    } catch (error) {
        try { await client.query('ROLLBACK'); } catch (rollbackError) { /* ignore */ }
        console.error('reactivateStaffAccount Error:', error);
        return res.status(500).json({ status: 'error', message: 'Server error while reactivating staff account' });
    } finally {
        client.release();
    }
};

// Upper bound on a single bulk staff action. Must comfortably exceed the total staff
// count so "select all" across the whole filtered list works (it was 1000, which broke
// once there were ~2,600 staff).
const MAX_BULK_STAFF = 10000;

// Write activity-log rows in small sequential chunks so a bulk action over thousands of
// staff doesn't fire thousands of concurrent inserts at the DB pool.
async function logActivityChunked(rows, build, chunkSize = 50) {
    for (let i = 0; i < rows.length; i += chunkSize) {
        await Promise.all(rows.slice(i, i + chunkSize).map(row => logActivity(build(row))));
    }
}

// Admin: enable/disable staff-dashboard access for one or many staff members.
// Body: { staff_profile_ids: [...], disabled: boolean }. Unlike deactivate, this
// leaves users.is_active and availability untouched — only the staff dashboard is locked.
exports.setStaffPortalAccess = async (req, res) => {
    const single = req.params.staff_profile_id;
    const ids = Array.from(new Set((single ? [single] : req.body.staff_profile_ids) || []));
    const { disabled } = req.body;

    if (typeof disabled !== 'boolean' || ids.length === 0 || ids.length > MAX_BULK_STAFF) {
        return res.status(400).json({ status: 'error', message: 'Provide staff_profile_ids and a boolean "disabled".' });
    }

    try {
        const updateRes = await db.query(
            `UPDATE staff_profiles SET portal_access_disabled = $1,
                    portal_access_disabled_reason = CASE WHEN $1 THEN 'MANUAL' ELSE NULL END
             WHERE staff_profile_id = ANY($2::uuid[])
             RETURNING staff_profile_id, full_name`,
            [disabled, ids]
        );

        try {
            const actorNameRes = await db.query('SELECT full_name FROM staff_profiles WHERE user_id = $1', [req.user.user_id]);
            const actorName = actorNameRes.rows[0]?.full_name || 'Admin';
            const actorRole = Array.isArray(req.user?.role) ? req.user.role[0] : req.user?.role;
            const cleanRole = typeof actorRole === 'string' ? actorRole.replace(/\{|\}/g, '').split(',')[0].trim() : String(actorRole);
            await logActivityChunked(updateRes.rows, row => ({
                actorUserId: req.user.user_id,
                actorName,
                actorRole: cleanRole,
                actionType: disabled ? 'STAFF_PORTAL_ACCESS_DISABLED' : 'STAFF_PORTAL_ACCESS_ENABLED',
                entityType: 'STAFF',
                entityId: String(row.staff_profile_id),
                details: { staff_name: row.full_name, bulk: ids.length > 1 },
            }));
        } catch (logErr) {
            console.error('Activity log failed (setStaffPortalAccess):', logErr.message);
        }

        return res.status(200).json({
            status: 'success',
            message: `Staff dashboard access ${disabled ? 'disabled' : 'enabled'} for ${updateRes.rowCount} staff member(s)`,
            data: { updated: updateRes.rowCount, requested: ids.length, disabled }
        });
    } catch (error) {
        console.error('setStaffPortalAccess Error:', error);
        return res.status(500).json({ status: 'error', message: 'Server error while updating staff dashboard access' });
    }
};

// Admin: show/hide one or many staff profiles on the public site (landing page + staff directory).
// Body: { staff_profile_ids: [...], visible: boolean } (bulk) or { visible } with :staff_profile_id (single).
exports.setStaffPublicVisibility = async (req, res) => {
    const single = req.params.staff_profile_id;
    const ids = Array.from(new Set((single ? [single] : req.body.staff_profile_ids) || []));
    const { visible } = req.body;

    if (typeof visible !== 'boolean' || ids.length === 0 || ids.length > MAX_BULK_STAFF) {
        return res.status(400).json({ status: 'error', message: 'Provide staff_profile_ids and a boolean "visible".' });
    }

    try {
        const updateRes = await db.query(
            `UPDATE staff_profiles SET show_on_public_site = $1
             WHERE staff_profile_id = ANY($2::uuid[])
             RETURNING staff_profile_id, full_name`,
            [visible, ids]
        );

        try {
            const actorNameRes = await db.query('SELECT full_name FROM staff_profiles WHERE user_id = $1', [req.user.user_id]);
            const actorName = actorNameRes.rows[0]?.full_name || 'Admin';
            const actorRole = Array.isArray(req.user?.role) ? req.user.role[0] : req.user?.role;
            const cleanRole = typeof actorRole === 'string' ? actorRole.replace(/\{|\}/g, '').split(',')[0].trim() : String(actorRole);
            await logActivityChunked(updateRes.rows, row => ({
                actorUserId: req.user.user_id,
                actorName,
                actorRole: cleanRole,
                actionType: visible ? 'STAFF_PUBLIC_VISIBILITY_ENABLED' : 'STAFF_PUBLIC_VISIBILITY_DISABLED',
                entityType: 'STAFF',
                entityId: String(row.staff_profile_id),
                details: { staff_name: row.full_name, bulk: ids.length > 1 },
            }));
        } catch (logErr) {
            console.error('Activity log failed (setStaffPublicVisibility):', logErr.message);
        }

        return res.status(200).json({
            status: 'success',
            message: `${updateRes.rowCount} staff profile(s) ${visible ? 'now shown on' : 'hidden from'} the public site`,
            data: { updated: updateRes.rowCount, requested: ids.length, visible }
        });
    } catch (error) {
        console.error('setStaffPublicVisibility Error:', error);
        return res.status(500).json({ status: 'error', message: 'Server error while updating public visibility' });
    }
};

// Get all staff members with optional filtering
exports.getAllStaff = async (req, res) => {
    try {
        // Optional query parameters for filtering
        const { status, verification_status, role, search = '', pending_migration = '', portal_access = '', live_in = '', hospital = '', public_site = '', sort_earnings = '', page = 1, limit = 10 } = req.query;

        // Opt-in sort by current earnings (highest first); default is newest first.
        const orderBy = sort_earnings === 'desc'
            ? 'sp.current_earnings DESC NULLS LAST, sp.created_at DESC'
            : 'sp.created_at DESC';

        // Build WHERE clause dynamically
        let whereClause = '';
        const queryParams = [];
        let paramIndex = 1;

        if (status) {
            whereClause += ` AND LOWER(sp.current_status) = $${paramIndex}`;
            queryParams.push(status.toLowerCase());
            paramIndex++;
        }

        if (verification_status) {
            whereClause += ` AND sp.verification_status = $${paramIndex}`;
            queryParams.push(verification_status);
            paramIndex++;
        }

        if (role) {
            whereClause += ` AND u.role @> ARRAY[$${paramIndex}]::user_role_enum[]`;
            queryParams.push(role);
            paramIndex++;
        }

        if (pending_migration === 'true') {
            whereClause += ` AND sp.onboarding_status = 'PENDING_MIGRATION'`;
        }

        // Staff dashboard (portal) access: 'enabled' = can log in to the staff portal,
        // 'disabled' = locked out (manually, or automatically after an expired leave).
        if (portal_access === 'enabled') {
            whereClause += ` AND sp.portal_access_disabled = false`;
        } else if (portal_access === 'disabled') {
            whereClause += ` AND sp.portal_access_disabled = true`;
        }

        // Public-site visibility: 'shown' = displayed on the public site, 'hidden' = not.
        if (public_site === 'shown') {
            whereClause += ` AND sp.show_on_public_site = true`;
        } else if (public_site === 'hidden') {
            whereClause += ` AND sp.show_on_public_site = false`;
        }

        // Care-setting preferences: 'yes' = willing, 'no' = not willing.
        if (live_in === 'yes' || live_in === 'no') {
            whereClause += ` AND COALESCE(sp.willing_to_live_in, false) = ${live_in === 'yes' ? 'true' : 'false'}`;
        }
        if (hospital === 'yes' || hospital === 'no') {
            whereClause += ` AND sp.willing_to_stay_at_hospital = ${hospital === 'yes' ? 'true' : 'false'}`;
        }

        if (search) {
            const trimmedSearch = search.trim();
            // mobile_number is stored in E.164 (e.g. +94741735541). A search string
            // that's purely phone-shaped may use the local 0-prefix or the +94
            // prefix — generate the other variant so both match the stored value.
            let phoneVariant = null;
            if (/^[0-9+\s-]+$/.test(trimmedSearch)) {
                const digitsOnly = trimmedSearch.replace(/\D/g, '');
                if (digitsOnly.length >= 7) {
                    if (digitsOnly.startsWith('0')) {
                        phoneVariant = `94${digitsOnly.slice(1)}`;
                    } else if (digitsOnly.startsWith('94')) {
                        phoneVariant = `0${digitsOnly.slice(2)}`;
                    }
                }
            }

            // Secondary numbers are matched by casting the JSONB array to text, so a
            // staff member is findable by any of their contact numbers (or the name
            // labeled against one), not just the primary/login one.
            const secondaryMatch = `COALESCE(sp.secondary_phone_numbers::text, '')`;

            // "EMP0014" / "EMP 0014" should find "EMP-0014"
            const empMatch = trimmedSearch.match(/^emp\s*-?\s*(\d+)$/i);
            if (empMatch) {
                whereClause += ` AND (sp.staff_code ILIKE $${paramIndex} OR sp.full_name ILIKE $${paramIndex + 1})`;
                queryParams.push(`%EMP-${empMatch[1]}%`, `%${trimmedSearch}%`);
                paramIndex += 2;
            } else if (phoneVariant) {
                whereClause += ` AND (sp.full_name ILIKE $${paramIndex} OR u.mobile_number ILIKE $${paramIndex} OR sp.staff_code ILIKE $${paramIndex} OR sp.designation ILIKE $${paramIndex} OR ${secondaryMatch} ILIKE $${paramIndex} OR u.mobile_number ILIKE $${paramIndex + 1} OR ${secondaryMatch} ILIKE $${paramIndex + 1})`;
                queryParams.push(`%${trimmedSearch}%`, `%${phoneVariant}%`);
                paramIndex += 2;
            } else {
                whereClause += ` AND (sp.full_name ILIKE $${paramIndex} OR u.mobile_number ILIKE $${paramIndex} OR sp.staff_code ILIKE $${paramIndex} OR sp.designation ILIKE $${paramIndex} OR ${secondaryMatch} ILIKE $${paramIndex})`;
                queryParams.push(`%${trimmedSearch}%`);
                paramIndex++;
            }
        }

        // Pagination
        const offset = (page - 1) * limit;

        // Tab/badge counts always reflect the full dataset, independent of the
        // current filters — mirrors clientController.getAllClients' counts behavior.
        const countsRes = await db.query(`
            SELECT
              COUNT(*) AS all_count,
              COUNT(*) FILTER (WHERE LOWER(sp.current_status) = 'available') AS available_count,
              COUNT(*) FILTER (WHERE LOWER(sp.current_status) = 'unavailable') AS unavailable_count,
              COUNT(*) FILTER (WHERE LOWER(sp.current_status) = 'assigned') AS assigned_count,
              COUNT(*) FILTER (WHERE LOWER(sp.current_status) = 'on_leave') AS on_leave_count,
              COUNT(*) FILTER (WHERE sp.onboarding_status = 'PENDING_MIGRATION') AS pending_migration_count,
              COUNT(*) FILTER (WHERE sp.portal_access_disabled = false) AS portal_enabled_count,
              COUNT(*) FILTER (WHERE sp.portal_access_disabled = true) AS portal_disabled_count,
              COUNT(*) FILTER (WHERE sp.show_on_public_site = true) AS public_shown_count,
              COUNT(*) FILTER (WHERE sp.show_on_public_site = false) AS public_hidden_count,
              COUNT(*) FILTER (WHERE sp.willing_to_live_in = true) AS live_in_count,
              COUNT(*) FILTER (WHERE COALESCE(sp.willing_to_live_in, false) = false) AS not_live_in_count,
              COUNT(*) FILTER (WHERE sp.willing_to_stay_at_hospital = true) AS hospital_count,
              COUNT(*) FILTER (WHERE sp.willing_to_stay_at_hospital = false) AS not_hospital_count
            FROM staff_profiles sp
            JOIN users u ON sp.user_id = u.user_id
        `);

        const countQuery = `
            SELECT COUNT(*) as total_count
            FROM staff_profiles sp
            JOIN users u ON sp.user_id = u.user_id
            WHERE 1=1 ${whereClause}
        `;

        const query = `
            SELECT
                sp.staff_profile_id,
                sp.full_name,
                sp.designation,
                sp.qualifications,
                sp.document_urls,
                sp.home_address,
                sp.location,
                sp.city_id,
                sp.gps_coordinates,
                sp.profile_picture_url,
                sp.current_status,
                sp.verification_status,
                sp.gender,
                sp.willing_to_live_in,
                sp.willing_to_stay_at_hospital,
                sp.can_dual_book,
                sp.date_of_birth,
                sp.experience_level,
                sp.doc_upload_token,
                ${STAFF_COMPLIANCE_SUMMARY_SQL} AS compliance_docs,
                sp.languages,
                sp.secondary_phone_numbers,
                sp.youtube_links,
                sp.admin_remarks,
                sp.created_at,
                sp.advance_threshold_amount,
                sp.current_earnings,
                sp.nic_number,
                sp.nic_front_url,
                sp.nic_back_url,
                sp.staff_code,
                sp.onboarding_status,
                sp.portal_access_disabled,
                sp.show_on_public_site,
                u.user_id,
                u.email,
                u.mobile_number,
                u.role,
                u.is_active,
                u.is_email_verified,
                u.created_at as user_created_at,
                active_assign.service_end_date as active_assignment_end_date,
                active_assign.booking_client_name as active_assignment_client
            FROM staff_profiles sp
            JOIN users u ON sp.user_id = u.user_id
            LEFT JOIN LATERAL (
                SELECT bsa.service_end_date,
                       COALESCE(NULLIF(CONCAT_WS(' ', NULLIF(cp.honorific, ''), cp.full_name), ''), sr.payer_name) AS booking_client_name
                FROM booking_staff_assignments bsa
                JOIN bookings b ON bsa.booking_id = b.booking_id
                LEFT JOIN client_profiles cp ON b.client_id = cp.client_profile_id
                LEFT JOIN service_requests sr ON b.request_id = sr.request_id
                WHERE bsa.staff_profile_id = sp.staff_profile_id
                  AND bsa.status IN ('ACTIVE', 'SCHEDULED')
                ORDER BY bsa.service_start_date DESC
                LIMIT 1
            ) active_assign ON true
            WHERE 1=1 ${whereClause}
            ORDER BY ${orderBy}
            LIMIT $${paramIndex} OFFSET $${paramIndex + 1}
        `;

        queryParams.push(limit, offset);

        // Execute both queries in parallel
        const [countResult, dataResult] = await Promise.all([
            db.query(countQuery, queryParams.slice(0, -2)), // Exclude limit and offset for count
            db.query(query, queryParams)
        ]);

        console.log('All fields returned:', Object.keys(dataResult.rows[0] || {}));
        console.log('Average rating present:', 'average_rating' in (dataResult.rows[0] || {}));
        const totalCount = parseInt(countResult.rows[0].total_count);
        const totalPages = Math.ceil(totalCount / limit);
        const c = countsRes.rows[0];

        res.status(200).json({
            status: 'success',
            data: dataResult.rows,
            pagination: {
                current_page: parseInt(page),
                total_pages: totalPages,
                total_count: totalCount,
                per_page: parseInt(limit),
                has_next: page < totalPages,
                has_prev: page > 1
            },
            counts: {
                All: parseInt(c.all_count, 10),
                available: parseInt(c.available_count, 10),
                unavailable: parseInt(c.unavailable_count, 10),
                assigned: parseInt(c.assigned_count, 10),
                on_leave: parseInt(c.on_leave_count, 10),
                pending_migration: parseInt(c.pending_migration_count, 10),
                portal_enabled: parseInt(c.portal_enabled_count, 10),
                portal_disabled: parseInt(c.portal_disabled_count, 10),
                public_shown: parseInt(c.public_shown_count, 10),
                public_hidden: parseInt(c.public_hidden_count, 10),
                live_in: parseInt(c.live_in_count, 10),
                not_live_in: parseInt(c.not_live_in_count, 10),
                hospital: parseInt(c.hospital_count, 10),
                not_hospital: parseInt(c.not_hospital_count, 10),
            }
        });

    } catch (error) {
        console.error('Get All Staff Error:', error);
        res.status(500).json({
            status: 'error',
            message: 'Server error while fetching staff members'
        });
    }
};

// Get all staff members with current_status as 'available'
exports.getAvailableStaff = async (req, res) => {
    try {
        const query = `
            SELECT 
                sp.staff_profile_id,
                sp.full_name,
                sp.designation,
                sp.qualifications,
                sp.document_urls,
                sp.home_address,
                sp.location,
                sp.city_id,
                sp.gps_coordinates,
                sp.profile_picture_url,
                sp.current_status,
                sp.verification_status,
                sp.gender,
                sp.willing_to_live_in,
                sp.willing_to_stay_at_hospital,
                sp.can_dual_book,
                sp.date_of_birth,
                sp.experience_level,
                sp.doc_upload_token,
                sp.created_at,
                sp.advance_threshold_amount,
                u.user_id,
                u.email,
                u.mobile_number,
                u.role,
                u.is_active,
                u.is_email_verified,
                u.created_at as user_created_at
            FROM staff_profiles sp
            JOIN users u ON sp.user_id = u.user_id
            WHERE sp.current_status = 'AVAILABLE'
            ORDER BY sp.created_at DESC
        `;

        const result = await db.query(query);

        res.status(200).json({
            status: 'success',
            data: result.rows,
            count: result.rows.length
        });

    } catch (error) {
        console.error('Get Available Staff Error:', error);
        res.status(500).json({
            status: 'error',
            message: 'Server error while fetching available staff members'
        });
    }
};

// Update staff member status to unavailable
exports.updateStaffToUnavailable = async (req, res) => {
    const { staff_profile_id } = req.params;

    try {
        const query = `
            UPDATE staff_profiles 
            SET current_status = 'UNAVAILABLE'
            WHERE staff_profile_id = $1
            RETURNING staff_profile_id, full_name, current_status
        `;

        const result = await db.query(query, [staff_profile_id]);

        if (result.rows.length === 0) {
            return res.status(404).json({ 
                status: 'error',
                message: 'Staff member not found' 
            });
        }

        res.status(200).json({
            status: 'success',
            message: 'Staff member status updated to unavailable',
            data: result.rows[0]
        });

    } catch (error) {
        console.error('Update Staff to Unavailable Error:', error);
        res.status(500).json({ 
            status: 'error',
            message: 'Server error while updating staff member status' 
        });
    }
};

// Update staff member status (general method)
exports.updateStaffStatus = async (req, res) => {
    const { staff_profile_id } = req.params;
    const { current_status } = req.body;

    try {
        const query = `
            UPDATE staff_profiles 
            SET current_status = $1
            WHERE staff_profile_id = $2
            RETURNING staff_profile_id, full_name, current_status
        `;

        const result = await db.query(query, [current_status, staff_profile_id]);

        if (result.rows.length === 0) {
            return res.status(404).json({ 
                status: 'error',
                message: 'Staff member not found' 
            });
        }

        res.status(200).json({
            status: 'success',
            message: `Staff member status updated to ${current_status}`,
            data: result.rows[0]
        });

    } catch (error) {
        console.error('Update Staff Status Error:', error);
        res.status(500).json({
            status: 'error',
            message: 'Server error while updating staff member status'
        });
    }
};

// Flag a staff member as able to hold several bookings at once (shifts a day at different
// different bookings). Admin-only; the assignment/swap checks read can_dual_book.
exports.updateStaffDualBooking = async (req, res) => {
    const { staff_profile_id } = req.params;
    const { can_dual_book } = req.body;

    if (typeof can_dual_book !== 'boolean') {
        return res.status(400).json({ status: 'error', message: 'can_dual_book must be true or false' });
    }

    try {
        // Turning it off while the staff member already holds more than one open booking would
        // leave them over the limit with no way to tell — make the admin free one first.
        if (!can_dual_book) {
            const openRes = await db.query(
                `SELECT COUNT(DISTINCT booking_id)::int AS n FROM booking_staff_assignments
                 WHERE staff_profile_id = $1 AND status IN ('ACTIVE', 'SCHEDULED')`,
                [staff_profile_id]
            );
            if (openRes.rows[0].n > 1) {
                return res.status(400).json({
                    status: 'error',
                    message: 'This staff member is currently on more than one booking. End one of them before removing the dual-booking badge.'
                });
            }
        }

        const result = await db.query(
            `UPDATE staff_profiles SET can_dual_book = $1
             WHERE staff_profile_id = $2
             RETURNING staff_profile_id, full_name, can_dual_book`,
            [can_dual_book, staff_profile_id]
        );
        if (result.rows.length === 0) {
            return res.status(404).json({ status: 'error', message: 'Staff member not found' });
        }

        logActivity({
            actorUserId: req.user.user_id,
            actorRole: Array.isArray(req.user.role) ? req.user.role[0] : req.user.role,
            actionType: can_dual_book ? 'STAFF_DUAL_BOOKING_ENABLED' : 'STAFF_DUAL_BOOKING_DISABLED',
            entityType: 'staff',
            entityId: String(staff_profile_id),
            details: { staff_profile_id, full_name: result.rows[0].full_name },
        }).catch((e) => console.error('[Staff] dual-booking activity log error:', e.message));

        res.status(200).json({
            status: 'success',
            message: can_dual_book ? 'Staff member can now be assigned to multiple bookings' : 'Dual-booking badge removed',
            data: result.rows[0]
        });
    } catch (error) {
        console.error('Update Staff Dual Booking Error:', error);
        res.status(500).json({ status: 'error', message: 'Server error while updating dual-booking badge' });
    }
};

const VALID_EXPERIENCE_LEVELS = ['BEGINNER', '1_YEAR', '2_YEARS', '3_YEARS', '4_YEARS', '5_YEARS', 'MORE_THAN_5_YEARS'];

// Update a staff member's years of experience.
// Admins can set this for any staff member; staff can only set their own (enforced below).
exports.updateStaffExperienceLevel = async (req, res) => {
    const { staff_profile_id } = req.params;
    const { experience_level } = req.body;

    if (!VALID_EXPERIENCE_LEVELS.includes(experience_level)) {
        return res.status(400).json({
            status: 'error',
            message: `Invalid experience level. Must be one of: ${VALID_EXPERIENCE_LEVELS.join(', ')}`
        });
    }

    try {
        const result = await db.query(
            `UPDATE staff_profiles
             SET experience_level = $1
             WHERE staff_profile_id = $2
             RETURNING staff_profile_id, full_name, experience_level`,
            [experience_level, staff_profile_id]
        );

        if (result.rows.length === 0) {
            return res.status(404).json({
                status: 'error',
                message: 'Staff member not found'
            });
        }

        res.status(200).json({
            status: 'success',
            message: 'Experience level updated successfully',
            data: result.rows[0]
        });

    } catch (error) {
        console.error('Update Staff Experience Level Error:', error);
        res.status(500).json({
            status: 'error',
            message: 'Server error while updating experience level'
        });
    }
};

// Record a payout to a staff member (company -> staff personal account)
exports.createStaffPayout = async (req, res) => {
        const { staff_profile_id } = req.params;
        const {
            amount,
            company_bank_account_id,
            staff_bank_account_id,
            payment_method,
            reference_number,
            notes,
            month_year,
            payment_date,
            period_from,
            period_to,
        } = req.body;

        if (!amount || isNaN(amount) || Number(amount) <= 0) {
            return res.status(400).json({ status: 'error', message: 'Invalid amount' });
        }

        // Optional work-day range the payout is for (both or neither).
        const isDay = (v) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v);
        if ((period_from || period_to) && !(isDay(period_from) && isDay(period_to) && period_from <= period_to)) {
            return res.status(400).json({ status: 'error', message: 'period_from and period_to must both be dates (YYYY-MM-DD), from on or before to' });
        }

        const parsedDate = parsePaymentDate(payment_date);
        if (parsedDate.error) {
            return res.status(400).json({ status: 'error', message: parsedDate.error });
        }
        const ledgerTimestamp = parsedDate.ledgerTimestamp;

        if (payment_method && !_VALID_PAYOUT_METHODS.includes(payment_method)) {
            return res.status(400).json({ status: 'error', message: `payment_method must be one of: ${_VALID_PAYOUT_METHODS.join(', ')}` });
        }

        if (payment_method === 'BANK_TRANSFER' && !company_bank_account_id) {
            return res.status(400).json({ status: 'error', message: 'company_bank_account_id is required for BANK_TRANSFER' });
        }

        const client = await db.pool.connect();
        try {
            await client.query('BEGIN');

            // Lock staff profile row to prevent race conditions
            const sel = await client.query(
                `SELECT current_earnings FROM staff_profiles WHERE staff_profile_id = $1 FOR UPDATE`,
                [staff_profile_id]
            );

            if (sel.rows.length === 0) {
                await client.query('ROLLBACK');
                return res.status(404).json({ status: 'error', message: 'Staff profile not found' });
            }

            const currentEarnings = parseFloat(sel.rows[0].current_earnings || 0);
            const payoutAmount = parseFloat(amount);

            if (payoutAmount > currentEarnings) {
                await client.query('ROLLBACK');
                return res.status(400).json({ status: 'error', message: 'Insufficient staff balance for payout' });
            }

            const newEarnings = (currentEarnings - payoutAmount).toFixed(2);

            await client.query(`UPDATE staff_profiles SET current_earnings = $1 WHERE staff_profile_id = $2`, [newEarnings, staff_profile_id]);

            await client.query(
                `UPDATE staff_wallet SET balance = CASE WHEN balance < 0 THEN balance - $1 ELSE GREATEST(balance - $1, 0) END, updated_at = NOW() WHERE staff_profile_id = $2`,
                [payoutAmount, staff_profile_id]
            );

            // A CASH payout is physical cash paid out of the till — route it to Petty Cash.
            const resolvedCompanyBankAccountId = await resolveBankAccountId(payment_method, company_bank_account_id);
            const salaryMonth = toDbMonth(req.body.salary_month);

            // Insert into transactions ledger
            const insertTrans = await client.query(
                `INSERT INTO transactions (staff_profile_id, category, amount, transaction_type, bank_account_id, payment_method, reference_number, verified_by, status, created_at)
                 VALUES ($1, 'STAFF_SALARY_PAID', $2, 'DEBIT', $3, $4, $5, $6, 'COMPLETED', COALESCE($7::timestamptz, NOW())) RETURNING transaction_id`,
                [staff_profile_id, payoutAmount, resolvedCompanyBankAccountId, payment_method || null, reference_number || null, req.user.user_id, ledgerTimestamp]
            );

            const transaction_id = insertTrans.rows[0].transaction_id;

            // Insert into staff_payments_tracking for audit
            const insertPayment = await client.query(
                `INSERT INTO staff_payments_tracking (staff_profile_id, company_bank_account_id, staff_bank_account_id, transaction_id, amount_paid, payment_method, reference_number, notes, paid_by, paid_at, status, created_at, period_from, period_to, salary_month)
                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, COALESCE($10::timestamptz, NOW()), 'COMPLETED', NOW(), $11::date, $12::date, $13::date)
                 RETURNING staff_payment_id`,
                [staff_profile_id, resolvedCompanyBankAccountId, payment_method === 'CASH' ? null : staff_bank_account_id || null, transaction_id, payoutAmount, payment_method || null, reference_number || null, notes || null, req.user.user_id, ledgerTimestamp, period_from || null, period_to || null, salaryMonth]
            );
            const staffPaymentId = insertPayment.rows[0].staff_payment_id;
            // Keep the unsettled-days list in step: this payout covers the oldest days it can.
            await payoutDays.settleDaysOldestFirst(client, staff_profile_id, payoutAmount, staffPaymentId);

            await client.query('COMMIT');

            try {
                const actorNameRes = await db.query('SELECT full_name FROM staff_profiles WHERE user_id = $1', [req.user.user_id]);
                const actorName = actorNameRes.rows[0]?.full_name || 'Admin';
                const actorRole = Array.isArray(req.user?.role) ? req.user.role[0] : req.user?.role;
                await logActivity({
                    actorUserId: req.user.user_id,
                    actorName,
                    actorRole: typeof actorRole === 'string' ? actorRole.replace(/\{|\}/g, '').split(',')[0].trim() : String(actorRole),
                    actionType: 'STAFF_PAYOUT_CREATED',
                    entityType: 'STAFF_PAYOUT',
                    entityId: String(transaction_id),
                    details: { staff_profile_id, amount: payoutAmount, payment_method: payment_method || null, period_from: period_from || null, period_to: period_to || null },
                });
            } catch (logErr) {
                console.error('Activity log failed (createStaffPayout):', logErr.message);
            }

            _sendSalaryPayoutNotifications(staff_profile_id, payoutAmount, payment_method, reference_number, notes, staffPaymentId, month_year || null, false, ledgerTimestamp)
                .catch(err => console.error('[Salary Notification] createStaffPayout:', err.message));

            return res.status(201).json({ status: 'success', message: 'Payout recorded', data: { transaction_id } });

        } catch (error) {
            try { await client.query('ROLLBACK'); } catch (e) { /* ignore */ }
            if (error.httpStatus) return res.status(error.httpStatus).json({ status: 'error', message: error.message });
            console.error('createStaffPayout Error:', error);
            return res.status(500).json({ status: 'error', message: 'Server error while recording payout' });
        } finally {
            client.release();
        }
};

// Void a recorded payout (STAFF_PAYOUT_VOID) — for a payout that was recorded wrongly
// (wrong staff, wrong amount, entered twice, never actually sent).
//   - current_earnings and staff_wallet get the amount back, so it is payable again.
//   - The STAFF_SALARY_PAID ledger row is deleted, the same way the client-payment
//     delete flow removes ledger rows (services/paymentEdits.js). Bank and petty-cash
//     balances are derived from COMPLETED transactions, so the company account is
//     restored automatically and every money-out report drops it.
//   - The staff_payments_tracking row is kept as the audit record (status VOIDED,
//     who/when/why, original transaction id). Payout totals all exclude VOIDED.
// The salary-sheet PDF already sent on WhatsApp cannot be recalled; it is not resent
// and the voided row is refused by the resend endpoints.
exports.voidStaffPayout = async (req, res) => {
    const { staff_profile_id, staff_payment_id } = req.params;
    const { reason, password } = req.body || {};
    const trimmedReason = String(reason || '').trim();

    if (!trimmedReason) {
        return res.status(400).json({ status: 'error', message: 'A reason is required to void a payout.' });
    }
    if (!password) {
        return res.status(400).json({ status: 'error', message: 'Password confirmation is required.' });
    }

    try {
        const userRes = await db.query('SELECT password_hash FROM users WHERE user_id = $1', [req.user.user_id]);
        const hash = userRes.rows[0]?.password_hash;
        if (!hash || !(await bcrypt.compare(String(password), hash))) {
            return res.status(401).json({ status: 'error', message: 'Incorrect password.' });
        }
    } catch (error) {
        console.error('voidStaffPayout password check error:', error);
        return res.status(500).json({ status: 'error', message: 'Failed to verify password' });
    }

    const actorNameRes = await db.query('SELECT full_name FROM staff_profiles WHERE user_id = $1', [req.user.user_id]).catch(() => ({ rows: [] }));
    let actorName = actorNameRes.rows[0]?.full_name;
    if (!actorName) {
        const ist = await db.query('SELECT full_name FROM internal_staff WHERE user_id = $1', [req.user.user_id]).catch(() => ({ rows: [] }));
        actorName = ist.rows[0]?.full_name || 'Admin';
    }

    const client = await db.pool.connect();
    try {
        await client.query('BEGIN');

        // Lock the staff profile first (same order as createStaffPayout) so a void
        // and a new payout for the same staff member serialize.
        const profileRes = await client.query(
            `SELECT full_name, COALESCE(current_earnings, 0) AS current_earnings
             FROM staff_profiles WHERE staff_profile_id = $1 FOR UPDATE`,
            [staff_profile_id]
        );
        if (!profileRes.rows.length) {
            await client.query('ROLLBACK');
            return res.status(404).json({ status: 'error', message: 'Staff profile not found' });
        }

        const payoutRes = await client.query(
            `SELECT * FROM staff_payments_tracking
             WHERE staff_payment_id = $1 AND staff_profile_id = $2
             FOR UPDATE`,
            [staff_payment_id, staff_profile_id]
        );
        if (!payoutRes.rows.length) {
            await client.query('ROLLBACK');
            return res.status(404).json({ status: 'error', message: 'Payout not found for this staff member' });
        }
        const payout = payoutRes.rows[0];
        if (payout.status === 'VOIDED') {
            await client.query('ROLLBACK');
            return res.status(409).json({ status: 'error', message: 'This payout has already been voided.' });
        }

        const amount = parseFloat(payout.amount_paid);
        const earningsBefore = parseFloat(profileRes.rows[0].current_earnings);

        await client.query(
            `UPDATE staff_profiles SET current_earnings = COALESCE(current_earnings, 0) + $1 WHERE staff_profile_id = $2`,
            [amount, staff_profile_id]
        );
        await client.query(
            `INSERT INTO staff_wallet (staff_profile_id, balance, updated_at)
             VALUES ($1, $2, NOW())
             ON CONFLICT (staff_profile_id)
             DO UPDATE SET balance = staff_wallet.balance + EXCLUDED.balance, updated_at = NOW()`,
            [staff_profile_id, amount]
        );
        await client.query(
            `INSERT INTO staff_wallet_transactions (staff_profile_id, type, amount, reason, reference_id, created_at)
             VALUES ($1, 'CREDIT', $2, 'PAYOUT_VOIDED', $3, NOW())`,
            [staff_profile_id, amount, payout.staff_payment_id]
        );

        await client.query(
            `UPDATE staff_payments_tracking
             SET status = 'VOIDED',
                 voided_at = NOW(),
                 voided_by_user_id = $1,
                 voided_by_name = $2,
                 void_reason = $3,
                 voided_transaction_id = transaction_id,
                 transaction_id = NULL
             WHERE staff_payment_id = $4`,
            [req.user.user_id, actorName, trimmedReason, payout.staff_payment_id]
        );

        if (payout.transaction_id) {
            await client.query(
                `DELETE FROM transactions WHERE transaction_id = $1 AND category = 'STAFF_SALARY_PAID'`,
                [payout.transaction_id]
            );
        }

        // Day-based payout: the days become payable again, and its bonus / deduction /
        // rounding lines are reversed so re-entering the payout does not double them.
        await payoutDays.releasePayoutDaysAndLines(client, staff_profile_id, payout.staff_payment_id);
        const earningsAfterRes = await client.query(
            `SELECT COALESCE(current_earnings, 0) AS e FROM staff_profiles WHERE staff_profile_id = $1`,
            [staff_profile_id]
        );
        const earningsAfterVoid = parseFloat(earningsAfterRes.rows[0].e);

        await client.query('COMMIT');

        try {
            await logActivity({
                actorUserId: req.user.user_id,
                actorName,
                actorRole: _extractActorRole(req.user?.role),
                actionType: 'STAFF_PAYOUT_VOIDED',
                entityType: 'STAFF_PAYOUT',
                entityId: String(payout.staff_payment_id),
                details: {
                    staff_profile_id,
                    staff_name: profileRes.rows[0].full_name,
                    amount,
                    payment_method: payout.payment_method,
                    reference_number: payout.reference_number,
                    paid_at: payout.paid_at,
                    company_bank_account_id: payout.company_bank_account_id,
                    removed_transaction_id: payout.transaction_id,
                    reason: trimmedReason,
                    earnings_before: earningsBefore,
                    earnings_after: earningsAfterVoid,
                },
            });
        } catch (logErr) {
            console.error('Activity log failed (voidStaffPayout):', logErr.message);
        }

        return res.status(200).json({
            status: 'success',
            message: 'Payout voided',
            data: { staff_payment_id: payout.staff_payment_id, amount, earnings_after: earningsAfterVoid },
        });
    } catch (error) {
        try { await client.query('ROLLBACK'); } catch (e) { /* ignore */ }
        console.error('voidStaffPayout Error:', error);
        return res.status(500).json({ status: 'error', message: 'Server error while voiding payout' });
    } finally {
        client.release();
    }
};

// GET /staff/:id/money-statement — see services/staffMoneyStatement.js
exports.getMoneyStatement = async (req, res) => {
    try {
        const data = await require('../services/staffMoneyStatement').getMoneyStatement(db, req.params.staff_profile_id);
        if (!data) return res.status(404).json({ status: 'error', message: 'Staff profile not found' });
        return res.status(200).json({ status: 'success', data });
    } catch (error) {
        console.error('getMoneyStatement Error:', error);
        return res.status(500).json({ status: 'error', message: 'Server error while loading the money statement' });
    }
};

// Edit / void a bonus or deduction (services/staffEntries.js). Reason + password required.
const _changeStaffEntry = (mode) => async (req, res) => {
    const { staff_profile_id, transaction_id } = req.params;
    const body = req.body || {};
    const reason = String(body.reason || '').trim();
    if (!reason) return res.status(400).json({ status: 'error', message: 'A reason is required.' });
    if (!body.password) return res.status(400).json({ status: 'error', message: 'Password confirmation is required.' });
    if (body.date !== undefined) {
        const parsed = parsePaymentDate(body.date);
        if (parsed.error || !/^\d{4}-\d{2}-\d{2}$/.test(String(body.date))) {
            return res.status(400).json({ status: 'error', message: 'Enter a valid date, not in the future.' });
        }
    }

    let client;
    try {
        const userRes = await db.query('SELECT password_hash, role FROM users WHERE user_id = $1', [req.user.user_id]);
        const hash = userRes.rows[0]?.password_hash;
        if (!hash || !(await bcrypt.compare(String(body.password), hash))) {
            return res.status(401).json({ status: 'error', message: 'Incorrect password.' });
        }
        const ist = await db.query('SELECT full_name FROM internal_staff WHERE user_id = $1', [req.user.user_id]);
        const actorName = ist.rows[0]?.full_name || 'Admin';

        const entries = require('../services/staffEntries');
        client = await db.pool.connect();
        await client.query('BEGIN');
        const change = mode === 'void'
            ? await entries.voidEntry(client, { staffProfileId: staff_profile_id, transactionId: transaction_id })
            : await entries.editEntry(client, {
                staffProfileId: staff_profile_id, transactionId: transaction_id,
                amount: body.amount, date: body.date, note: body.note, salaryMonth: body.salary_month, reason,
                actor: { userId: req.user.user_id, name: actorName },
            });
        await client.query('COMMIT');

        try {
            await logActivity({
                actorUserId: req.user.user_id,
                actorName,
                actorRole: _extractActorRole(req.user?.role),
                actionType: mode === 'void' ? 'STAFF_ENTRY_VOIDED' : 'STAFF_ENTRY_EDITED',
                entityType: 'STAFF',
                entityId: String(staff_profile_id),
                details: { staff_profile_id, transaction_id, ...change, reason },
            });
        } catch (logErr) {
            console.error('Activity log failed (staff entry):', logErr.message);
        }
        return res.status(200).json({ status: 'success', message: mode === 'void' ? 'Entry voided' : 'Entry updated' });
    } catch (error) {
        if (client) { try { await client.query('ROLLBACK'); } catch (e) { /* ignore */ } }
        if (error.httpStatus) return res.status(error.httpStatus).json({ status: 'error', message: error.message });
        console.error('changeStaffEntry Error:', error);
        return res.status(500).json({ status: 'error', message: 'Server error while changing the entry' });
    } finally {
        if (client) client.release();
    }
};
exports.editStaffEntry = _changeStaffEntry('edit');
exports.voidStaffEntry = _changeStaffEntry('void');

// ── Day-based payouts ────────────────────────────────────────────────────────

// GET /staff/:id/payout-days — the unsettled days, balance and brought-forward amount that
// the Record payout drawer works from.
exports.getPayoutDays = async (req, res) => {
    try {
        const data = await payoutDays.getPayoutDays(db, req.params.staff_profile_id);
        return res.status(200).json({ status: 'success', data });
    } catch (error) {
        if (error.httpStatus) return res.status(error.httpStatus).json({ status: 'error', message: error.message });
        console.error('getPayoutDays Error:', error);
        return res.status(500).json({ status: 'error', message: 'Server error while loading the days' });
    }
};

// GET /staff/:id/payouts/:staff_payment_id/breakdown — the days and extra lines a payout covered.
exports.getPayoutBreakdown = async (req, res) => {
    try {
        const owner = await db.query(
            `SELECT 1 FROM staff_payments_tracking WHERE staff_payment_id = $1 AND staff_profile_id = $2`,
            [req.params.staff_payment_id, req.params.staff_profile_id]
        );
        if (!owner.rows.length) return res.status(404).json({ status: 'error', message: 'Payout not found for this staff member' });
        const data = await payoutDays.getPayoutBreakdown(db, req.params.staff_payment_id);
        return res.status(200).json({ status: 'success', data });
    } catch (error) {
        console.error('getPayoutBreakdown Error:', error);
        return res.status(500).json({ status: 'error', message: 'Server error while loading the payout days' });
    }
};

// POST /staff/:id/payouts/by-days — record a payout for the ticked days (see
// services/staffPayoutDays.js). Rate edits, day confirmations, bonuses, deductions,
// rounding and the payout all commit together or not at all.
exports.createStaffPayoutByDays = async (req, res) => {
    const { staff_profile_id } = req.params;
    const b = req.body || {};

    const method = b.payment_method || 'BANK_TRANSFER';
    if (!_VALID_PAYOUT_METHODS.includes(method)) {
        return res.status(400).json({ status: 'error', message: `payment_method must be one of: ${_VALID_PAYOUT_METHODS.join(', ')}` });
    }
    if (method === 'BANK_TRANSFER' && !b.company_bank_account_id) {
        return res.status(400).json({ status: 'error', message: 'Choose the company account the bank transfer is paid from.' });
    }
    const parsedDate = parsePaymentDate(b.payment_date);
    if (parsedDate.error) return res.status(400).json({ status: 'error', message: parsedDate.error });
    let salaryMonth;
    try { salaryMonth = toDbMonth(b.salary_month); }
    catch (e) { return res.status(400).json({ status: 'error', message: e.message }); }

    const can = {
        correct: await userHasPermission(req.user, 'BOOKING_CORRECT_AMOUNT'),
        bonus: await userHasPermission(req.user, 'STAFF_APPLY_BONUS'),
        deduct: await userHasPermission(req.user, 'STAFF_APPLY_DEDUCTION'),
        confirm: await userHasPermission(req.user, 'ATTENDANCE_CONFIRM_SALARY'),
    };

    const nameRes = await db.query('SELECT full_name FROM staff_profiles WHERE user_id = $1', [req.user.user_id]).catch(() => ({ rows: [] }));
    let actorName = nameRes.rows[0]?.full_name;
    if (!actorName) {
        const ist = await db.query('SELECT full_name FROM internal_staff WHERE user_id = $1', [req.user.user_id]).catch(() => ({ rows: [] }));
        actorName = ist.rows[0]?.full_name || 'Admin';
    }

    const companyAccountId = await resolveBankAccountId(method, b.company_bank_account_id);
    const client = await db.pool.connect();
    let result;
    try {
        await client.query('BEGIN');
        result = await payoutDays.recordPayoutByDays(client, {
            staffProfileId: staff_profile_id,
            actor: { userId: req.user.user_id, name: actorName },
            can,
            days: Array.isArray(b.days) ? b.days : [],
            rateReason: b.rate_reason,
            assignmentRates: Array.isArray(b.assignment_rates) ? b.assignment_rates : [],
            includeCarry: !!b.include_carry,
            bonuses: Array.isArray(b.bonuses) ? b.bonuses : [],
            deductions: Array.isArray(b.deductions) ? b.deductions : [],
            rounding: Number(b.rounding) || 0,
            expectedAmount: b.expected_amount,
            payment: {
                salaryMonth, method, companyAccountId, staffAccountId: method === 'CASH' ? null : b.staff_bank_account_id || null,
                reference: b.reference_number ? String(b.reference_number).trim() : null,
                notes: b.notes ? String(b.notes).trim() : null,
                ledgerTimestamp: parsedDate.ledgerTimestamp,
            },
        });
        await client.query('COMMIT');
    } catch (error) {
        try { await client.query('ROLLBACK'); } catch (e) { /* ignore */ }
        const code = error.httpStatus || error.statusCode;
        if (code) return res.status(code).json({ status: 'error', message: error.message });
        console.error('createStaffPayoutByDays Error:', error);
        return res.status(500).json({ status: 'error', message: 'Server error while recording payout' });
    } finally {
        client.release();
    }

    try {
        await logActivity({
            actorUserId: req.user.user_id,
            actorName,
            actorRole: _extractActorRole(req.user?.role),
            actionType: 'STAFF_PAYOUT_CREATED',
            entityType: 'STAFF_PAYOUT',
            entityId: String(result.transactionId),
            details: {
                staff_profile_id, staff_name: result.staffName, amount: result.payAmount, payment_method: method,
                by_days: true, days: result.daysCount, days_total: result.daysTotal,
                brought_forward_included: result.carryIncluded, bonuses: result.bonusTotal,
                deductions: result.deductionTotal, rounding: result.rounding,
                rate_edits: result.rateEdits, assignment_rate_updates: result.rateUpdates,
                days_confirmed: result.confirmed,
            },
        });
    } catch (logErr) {
        console.error('Activity log failed (createStaffPayoutByDays):', logErr.message);
    }

    // Salary sheet: generated for the payout month, NOT sent (use Resend).
    const sheetDay = _colomboDay(parsedDate.ledgerTimestamp || new Date());
    _sendSalaryPayoutNotifications(
        staff_profile_id, result.payAmount, method, b.reference_number, b.notes, result.staffPaymentId,
        { year: sheetDay.year, month: sheetDay.month }, false, parsedDate.ledgerTimestamp
    ).catch(err => console.error('[Salary Notification] createStaffPayoutByDays:', err.message));

    return res.status(201).json({
        status: 'success',
        message: 'Payout recorded',
        data: {
            transaction_id: result.transactionId, staff_payment_id: result.staffPaymentId, amount: result.payAmount,
            days: result.daysCount, rate_edits: result.rateEdits.length, days_confirmed: result.confirmed.length,
        },
    });
};

// POST /staff/:staff_profile_id/payout-days/rates — save rate changes (credited unpaid days and/or
// the rate going forward) now, without recording a payout.
exports.applyPayoutRateChanges = async (req, res) => {
    const { staff_profile_id } = req.params;
    const b = req.body || {};
    const can = { correct: await userHasPermission(req.user, 'BOOKING_CORRECT_AMOUNT') };
    const nameRes = await db.query('SELECT full_name FROM staff_profiles WHERE user_id = $1', [req.user.user_id]).catch(() => ({ rows: [] }));
    let actorName = nameRes.rows[0]?.full_name;
    if (!actorName) {
        const ist = await db.query('SELECT full_name FROM internal_staff WHERE user_id = $1', [req.user.user_id]).catch(() => ({ rows: [] }));
        actorName = ist.rows[0]?.full_name || 'Admin';
    }
    const client = await db.pool.connect();
    try {
        await client.query('BEGIN');
        const result = await payoutDays.applyRateChanges(client, {
            staffProfileId: staff_profile_id, actor: { userId: req.user.user_id, name: actorName }, can,
            edits: Array.isArray(b.edits) ? b.edits : [],
            assignmentRates: Array.isArray(b.assignment_rates) ? b.assignment_rates : [],
            reason: b.reason,
        });
        await client.query('COMMIT');
        return res.status(200).json({ status: 'success', message: 'Rate changes saved', data: result });
    } catch (error) {
        try { await client.query('ROLLBACK'); } catch (e) { /* ignore */ }
        const code = error.httpStatus || error.statusCode;
        if (code) return res.status(code).json({ status: 'error', message: error.message });
        console.error('applyPayoutRateChanges Error:', error);
        return res.status(500).json({ status: 'error', message: 'Server error while saving rate changes' });
    } finally {
        client.release();
    }
};

// 'YYYY-MM-DD' (and year/month) of a timestamp in Sri Lanka time, the business day.
const _colomboDay = (ts) => {
    const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Colombo', year: 'numeric', month: '2-digit', day: '2-digit' })
        .formatToParts(new Date(ts))
        .reduce((o, p) => ({ ...o, [p.type]: p.value }), {});
    return { iso: `${parts.year}-${parts.month}-${parts.day}`, year: Number(parts.year), month: Number(parts.month) };
};

// Edit a recorded payout in place (STAFF_PAYOUT_EDIT). Any of amount, payment_date,
// payment_method, company_bank_account_id, staff_bank_account_id, reference_number,
// notes may be sent; fields left out keep their value. A reason and the user's
// password are required.
//   - Amount: the difference (new − old) comes off current_earnings and the wallet
//     (wallet keeps the payout rule: floored at 0 unless already negative). An
//     increase may not exceed what is still outstanding, same as recording a payout.
//   - The STAFF_SALARY_PAID ledger row and the staff_payments_tracking row are both
//     updated in place and stamped "Edited" (original_amount kept from the first edit).
//     Bank / petty-cash balances derive from the ledger, so they follow automatically,
//     including a move between accounts when the method or company account changes.
//   - The salary sheet PDF is regenerated afterwards; it is NOT resent (use Resend).
exports.editStaffPayout = async (req, res) => {
    const { staff_profile_id, staff_payment_id } = req.params;
    const body = req.body || {};
    const trimmedReason = String(body.reason || '').trim();

    if (!trimmedReason) {
        return res.status(400).json({ status: 'error', message: 'A reason is required to edit a payout.' });
    }
    if (!body.password) {
        return res.status(400).json({ status: 'error', message: 'Password confirmation is required.' });
    }
    if (body.amount !== undefined && (isNaN(body.amount) || Number(body.amount) <= 0)) {
        return res.status(400).json({ status: 'error', message: 'Amount must be greater than zero. To cancel a payout, void it instead.' });
    }
    if (body.payment_method !== undefined && !_VALID_PAYOUT_METHODS.includes(body.payment_method)) {
        return res.status(400).json({ status: 'error', message: `payment_method must be one of: ${_VALID_PAYOUT_METHODS.join(', ')}` });
    }
    let parsedDate = { paymentDate: null };
    if (body.payment_date !== undefined && body.payment_date !== null && body.payment_date !== '') {
        parsedDate = parsePaymentDate(body.payment_date);
        if (parsedDate.error) return res.status(400).json({ status: 'error', message: parsedDate.error });
    }

    let newSalaryMonth = null; // null = unchanged
    if (body.salary_month !== undefined) {
        try { newSalaryMonth = toDbMonth(body.salary_month); }
        catch (e) { return res.status(400).json({ status: 'error', message: e.message }); }
    }

    try {
        const userRes = await db.query('SELECT password_hash FROM users WHERE user_id = $1', [req.user.user_id]);
        const hash = userRes.rows[0]?.password_hash;
        if (!hash || !(await bcrypt.compare(String(body.password), hash))) {
            return res.status(401).json({ status: 'error', message: 'Incorrect password.' });
        }
    } catch (error) {
        console.error('editStaffPayout password check error:', error);
        return res.status(500).json({ status: 'error', message: 'Failed to verify password' });
    }

    const actorNameRes = await db.query('SELECT full_name FROM staff_profiles WHERE user_id = $1', [req.user.user_id]).catch(() => ({ rows: [] }));
    let actorName = actorNameRes.rows[0]?.full_name;
    if (!actorName) {
        const ist = await db.query('SELECT full_name FROM internal_staff WHERE user_id = $1', [req.user.user_id]).catch(() => ({ rows: [] }));
        actorName = ist.rows[0]?.full_name || 'Admin';
    }

    const fail = (status, message) => Object.assign(new Error(message), { httpStatus: status });
    const client = await db.pool.connect();
    let result;
    try {
        await client.query('BEGIN');

        // Same lock order as createStaffPayout / voidStaffPayout.
        const profileRes = await client.query(
            `SELECT full_name, COALESCE(current_earnings, 0) AS current_earnings
             FROM staff_profiles WHERE staff_profile_id = $1 FOR UPDATE`,
            [staff_profile_id]
        );
        if (!profileRes.rows.length) throw fail(404, 'Staff profile not found');

        const payoutRes = await client.query(
            `SELECT * FROM staff_payments_tracking
             WHERE staff_payment_id = $1 AND staff_profile_id = $2
             FOR UPDATE`,
            [staff_payment_id, staff_profile_id]
        );
        if (!payoutRes.rows.length) throw fail(404, 'Payout not found for this staff member');
        const p = payoutRes.rows[0];
        if (p.status === 'VOIDED') throw fail(409, 'This payout has been voided and can no longer be edited.');
        if (p.status !== 'COMPLETED') throw fail(409, `Only paid payouts can be edited (this one is ${p.status}).`);

        // ── work out the new values ──
        const oldAmount = parseFloat(p.amount_paid);
        const newAmount = body.amount !== undefined ? Math.round(parseFloat(body.amount) * 100) / 100 : oldAmount;

        // A payout recorded against specific days is made of those days (and its lines), so
        // its total cannot be retyped. Void it and record it again with the right days/rates.
        if (newAmount !== oldAmount) {
            const linked = await client.query(
                `SELECT 1 FROM staff_daily_attendance WHERE paid_out_payout_id = $1 LIMIT 1`,
                [p.staff_payment_id]
            );
            if (linked.rows.length) {
                throw fail(400, 'This payout covers specific days, so its amount cannot be edited. Void it and record it again with the right days and rates. Date, method, accounts, reference and notes can still be edited.');
            }
        }
        const newMethod = body.payment_method !== undefined ? body.payment_method : (p.payment_method || 'BANK_TRANSFER');

        let newCompanyAccount;
        if (newMethod === 'CASH') {
            newCompanyAccount = await resolveBankAccountId('CASH', null);
        } else if (body.company_bank_account_id !== undefined && body.company_bank_account_id !== '') {
            newCompanyAccount = body.company_bank_account_id || null;
        } else {
            // Keep the old account, unless it was the petty-cash one used for a CASH payout.
            newCompanyAccount = p.payment_method === 'CASH' ? null : p.company_bank_account_id;
        }
        if (newMethod === 'BANK_TRANSFER' && !newCompanyAccount) {
            throw fail(400, 'Choose the company account the bank transfer was paid from.');
        }
        if (newCompanyAccount && String(newCompanyAccount) !== String(p.company_bank_account_id)) {
            const acc = await client.query('SELECT account_id FROM bank_accounts WHERE account_id = $1', [newCompanyAccount]);
            if (!acc.rows.length) throw fail(400, 'Company account not found');
        }

        let newStaffAccount = p.staff_bank_account_id;
        if (body.staff_bank_account_id !== undefined) {
            newStaffAccount = body.staff_bank_account_id || null;
            if (newStaffAccount && String(newStaffAccount) !== String(p.staff_bank_account_id)) {
                const sAcc = await client.query(
                    'SELECT 1 FROM staff_bank_accounts WHERE staff_bank_account_id = $1 AND staff_profile_id = $2',
                    [newStaffAccount, staff_profile_id]
                );
                if (!sAcc.rows.length) throw fail(400, "That bank account doesn't belong to this staff member");
            }
        }

        if (newMethod === 'CASH') newStaffAccount = null;

        const newRef = body.reference_number !== undefined ? (String(body.reference_number || '').trim() || null) : p.reference_number;
        const newNotes = body.notes !== undefined ? (String(body.notes || '').trim() || null) : p.notes;

        // Date: only move the timestamp when the day actually changes.
        const oldDay = _colomboDay(p.paid_at).iso;
        let newPaidAt = p.paid_at;
        const dateChanged = !!parsedDate.paymentDate && parsedDate.paymentDate !== oldDay;
        if (dateChanged) newPaidAt = parsedDate.ledgerTimestamp || new Date();

        const changes = {};
        const note = (k, from, to) => { if (String(from ?? '') !== String(to ?? '')) changes[k] = { from: from ?? null, to: to ?? null }; };
        note('amount', oldAmount.toFixed(2), newAmount.toFixed(2));
        note('payment_method', p.payment_method, newMethod);
        note('company_bank_account_id', p.company_bank_account_id, newCompanyAccount);
        note('staff_bank_account_id', p.staff_bank_account_id, newStaffAccount);
        note('reference_number', p.reference_number, newRef);
        note('notes', p.notes, newNotes);
        if (newSalaryMonth) {
            const cur = await client.query(`SELECT to_char(salary_month, 'YYYY-MM') AS m FROM staff_payments_tracking WHERE staff_payment_id = $1`, [p.staff_payment_id]);
            note('salary_month', cur.rows[0]?.m, newSalaryMonth.slice(0, 7));
        }
        if (dateChanged) changes.payment_date = { from: oldDay, to: parsedDate.paymentDate };
        if (!Object.keys(changes).length) throw fail(400, 'Nothing was changed.');

        // ── balances ──
        const delta = Math.round((newAmount - oldAmount) * 100) / 100;
        const earningsBefore = parseFloat(profileRes.rows[0].current_earnings);
        if (delta > 0 && delta > earningsBefore) {
            throw fail(400, `The increase (Rs. ${delta.toLocaleString('en-US')}) is more than this staff member's outstanding balance (Rs. ${earningsBefore.toLocaleString('en-US')}).`);
        }
        const earningsAfter = Math.round((earningsBefore - delta) * 100) / 100;

        if (delta !== 0) {
            await client.query(
                `UPDATE staff_profiles SET current_earnings = $1 WHERE staff_profile_id = $2`,
                [earningsAfter.toFixed(2), staff_profile_id]
            );
            // Same rule as recording a payout: floor at 0 unless the wallet is already negative.
            await client.query(
                `UPDATE staff_wallet SET balance = CASE WHEN balance < 0 THEN balance - $1 ELSE GREATEST(balance - $1, 0) END, updated_at = NOW() WHERE staff_profile_id = $2`,
                [delta, staff_profile_id]
            );
            await client.query(
                `INSERT INTO staff_wallet_transactions (staff_profile_id, type, amount, reason, reference_id, created_at)
                 VALUES ($1, $2, $3, 'PAYOUT_EDITED', $4, NOW())`,
                [staff_profile_id, delta > 0 ? 'DEBIT' : 'CREDIT', Math.abs(delta), p.staff_payment_id]
            );
        }

        // ── ledger row (drives bank / petty-cash balances and money-out reports) ──
        if (p.transaction_id) {
            await client.query(
                `UPDATE transactions
                 SET amount = $2, payment_method = $3, bank_account_id = $4, reference_number = $5,
                     created_at = COALESCE($6, created_at),
                     original_amount = CASE WHEN amount <> $2 THEN COALESCE(original_amount, amount) ELSE original_amount END,
                     edited_at = NOW(), edited_by = $7, edited_by_name = $8, edit_reason = $9,
                     edit_count = edit_count + 1
                 WHERE transaction_id = $1 AND category = 'STAFF_SALARY_PAID'`,
                [p.transaction_id, newAmount, newMethod, newCompanyAccount, newRef, dateChanged ? newPaidAt : null, req.user.user_id, actorName, trimmedReason]
            );
        }

        // ── payout record ──
        await client.query(
            `UPDATE staff_payments_tracking
             SET amount_paid = $2, payment_method = $3, company_bank_account_id = $4, staff_bank_account_id = $5,
                 reference_number = $6, notes = $7, paid_at = COALESCE($8, paid_at),
                 original_amount = CASE WHEN amount_paid <> $2 THEN COALESCE(original_amount, amount_paid) ELSE original_amount END,
                 edited_at = NOW(), edited_by = $9, edited_by_name = $10, edit_reason = $11,
                 edit_count = edit_count + 1
             WHERE staff_payment_id = $1`,
            [p.staff_payment_id, newAmount, newMethod, newCompanyAccount, newStaffAccount, newRef, newNotes, dateChanged ? newPaidAt : null,
             req.user.user_id, actorName, trimmedReason]
        );

        if (changes.salary_month) {
            await client.query(`UPDATE staff_payments_tracking SET salary_month = $2::date WHERE staff_payment_id = $1`, [p.staff_payment_id, newSalaryMonth]);
            // Bonuses / deductions / rounding entered on this payout move with it.
            await client.query(
                `UPDATE transactions SET salary_month = $2::date
                 WHERE transaction_id IN (SELECT transaction_id FROM staff_payout_lines WHERE staff_payment_id = $1 AND voided_at IS NULL)`,
                [p.staff_payment_id, newSalaryMonth]
            );
        }

        await client.query('COMMIT');
        result = { p, newAmount, newMethod, newRef, newNotes, newPaidAt, delta, earningsBefore, earningsAfter, changes, staffName: profileRes.rows[0].full_name };
    } catch (error) {
        try { await client.query('ROLLBACK'); } catch (e) { /* ignore */ }
        if (error.httpStatus) return res.status(error.httpStatus).json({ status: 'error', message: error.message });
        console.error('editStaffPayout Error:', error);
        return res.status(500).json({ status: 'error', message: 'Server error while editing payout' });
    } finally {
        client.release();
    }

    const { p, newAmount, newMethod, newRef, newNotes, newPaidAt, delta, earningsBefore, earningsAfter, changes, staffName } = result;

    try {
        await logActivity({
            actorUserId: req.user.user_id,
            actorName,
            actorRole: _extractActorRole(req.user?.role),
            actionType: 'STAFF_PAYOUT_EDITED',
            entityType: 'STAFF_PAYOUT',
            entityId: String(p.staff_payment_id),
            details: {
                staff_profile_id,
                staff_name: staffName,
                transaction_id: p.transaction_id,
                changes,
                reason: trimmedReason,
                earnings_before: earningsBefore,
                earnings_after: earningsAfter,
            },
        });
    } catch (logErr) {
        console.error('Activity log failed (editStaffPayout):', logErr.message);
    }

    // Regenerate the salary sheet (for the month the payout now falls in) so Resend
    // sends the corrected figures. Not sent to the staff member here.
    const day = _colomboDay(newPaidAt);
    let sheetRegenerated = true;
    try {
        await _sendSalaryPayoutNotifications(
            staff_profile_id, newAmount, newMethod, newRef, newNotes, p.staff_payment_id,
            { year: day.year, month: day.month }, false, newPaidAt
        );
    } catch (pdfErr) {
        sheetRegenerated = false;
        console.error('[Salary Sheet] regenerate after editStaffPayout failed:', pdfErr.message);
    }

    return res.status(200).json({
        status: 'success',
        message: sheetRegenerated ? 'Payout updated' : 'Payout updated, but the salary sheet could not be regenerated',
        data: {
            staff_payment_id: p.staff_payment_id,
            amount: newAmount,
            difference: delta,
            earnings_after: earningsAfter,
            changes,
            sheet_regenerated: sheetRegenerated,
        },
    });
};

// Apply a manual deduction to a staff member's earnings and wallet
exports.createStaffDeduction = async (req, res) => {
    const { staff_profile_id } = req.params;
    const { amount, reason, date } = req.body;

    if (!amount || isNaN(amount) || Number(amount) <= 0) {
        return res.status(400).json({ status: 'error', message: 'Invalid amount' });
    }
    if (!reason || !String(reason).trim()) {
        return res.status(400).json({ status: 'error', message: 'Reason is required' });
    }

    const parsedDate = parsePaymentDate(date);
    if (parsedDate.error) return res.status(400).json({ status: 'error', message: parsedDate.error.replace('payment_date', 'date') });
    const entryAt = parsedDate.ledgerTimestamp; // null = now

    let salaryMonth;
    try { salaryMonth = toDbMonthOr(req.body.salary_month, date); }
    catch (e) { return res.status(400).json({ status: 'error', message: e.message }); }

    const client = await db.pool.connect();
    try {
        await client.query('BEGIN');

        const sel = await client.query(
            `SELECT sp.current_earnings, sp.full_name, u.mobile_number,
                    COALESCE(sw.balance, 0) AS wallet_balance
             FROM staff_profiles sp
             JOIN users u ON u.user_id = sp.user_id
             LEFT JOIN staff_wallet sw ON sw.staff_profile_id = sp.staff_profile_id
             WHERE sp.staff_profile_id = $1
             FOR UPDATE OF sp`,
            [staff_profile_id]
        );

        if (!sel.rows.length) {
            await client.query('ROLLBACK');
            return res.status(404).json({ status: 'error', message: 'Staff profile not found' });
        }

        const { current_earnings, full_name, mobile_number, wallet_balance } = sel.rows[0];
        const deductionAmount = parseFloat(amount);
        const trimmedReason = String(reason).trim();

        // A deduction larger than the balance leaves it negative, to be recovered
        // from later earnings. Flooring at 0 would silently drop part of it.
        const newEarnings = (parseFloat(current_earnings || 0) - deductionAmount).toFixed(2);
        await client.query(
            `UPDATE staff_profiles SET current_earnings = $1 WHERE staff_profile_id = $2`,
            [newEarnings, staff_profile_id]
        );

        await client.query(
            `INSERT INTO staff_wallet (staff_profile_id, balance, updated_at)
             VALUES ($2, -($1::numeric), NOW())
             ON CONFLICT (staff_profile_id)
             DO UPDATE SET balance = staff_wallet.balance - $1::numeric, updated_at = NOW()`,
            [deductionAmount, staff_profile_id]
        );

        const insertTrans = await client.query(
            `INSERT INTO transactions (staff_profile_id, category, amount, transaction_type, notes, created_by, verified_by, status, created_at, salary_month)
             VALUES ($1, 'STAFF_DEDUCTION', $2, 'DEBIT', $3, $4, $4, 'COMPLETED', COALESCE($5::timestamptz, NOW()), $6::date)
             RETURNING transaction_id`,
            [staff_profile_id, deductionAmount, trimmedReason, req.user.user_id, entryAt, salaryMonth]
        );
        const transaction_id = insertTrans.rows[0].transaction_id;

        await client.query(
            `INSERT INTO staff_wallet_transactions (staff_profile_id, type, amount, reason, reference_id, created_at)
             VALUES ($1, 'DEBIT', $2, 'MANUAL_DEDUCTION', $3, COALESCE($4::timestamptz, NOW()))`,
            [staff_profile_id, deductionAmount, transaction_id, entryAt]
        );

        await client.query('COMMIT');

        try {
            const actorNameRes = await db.query('SELECT full_name FROM staff_profiles WHERE user_id = $1', [req.user.user_id]);
            const actorName = actorNameRes.rows[0]?.full_name || 'Admin';
            const actorRole = Array.isArray(req.user?.role) ? req.user.role[0] : req.user?.role;
            await logActivity({
                actorUserId: req.user.user_id,
                actorName,
                actorRole: typeof actorRole === 'string' ? actorRole.replace(/\{|\}/g, '').split(',')[0].trim() : String(actorRole),
                actionType: 'DEDUCTION_APPLIED',
                entityType: 'STAFF',
                entityId: String(staff_profile_id),
                details: { staff_name: full_name, amount: deductionAmount, reason: trimmedReason },
            });
        } catch (logErr) {
            console.error('Activity log failed (createStaffDeduction):', logErr.message);
        }

        if (mobile_number) {
            const formattedDate = new Date().toLocaleDateString('en-US', { year: 'numeric', month: 'short', day: 'numeric' });
            const formattedAmount = `Rs. ${deductionAmount.toLocaleString('en-LK', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

            try {
                await sendStaffDeductionNotice(mobile_number, full_name, formattedAmount, trimmedReason, formattedDate);
            } catch (waErr) {
                console.error('WhatsApp deduction notice failed:', waErr.message);
            }

            try {
                await sendSms(mobile_number, `VCare: Dear ${full_name}, a deduction of ${formattedAmount} has been applied to your earnings. Reason: ${trimmedReason}. Date: ${formattedDate}. Contact us for queries.`, 'staff_deduction');
            } catch (smsErr) {
                console.error('SMS deduction notice failed:', smsErr.message);
            }
        }

        return res.status(201).json({ status: 'success', message: 'Deduction applied', data: { transaction_id } });

    } catch (error) {
        console.error('createStaffDeduction Error:', error);
        try { await client.query('ROLLBACK'); } catch (e) { /* ignore */ }
        return res.status(500).json({ status: 'error', message: 'Server error while applying deduction' });
    } finally {
        client.release();
    }
};

// Get deduction history for a staff member
exports.getStaffDeductions = async (req, res) => {
    const { staff_profile_id } = req.params;
    const page = parseInt(req.query.page) || 1;
    const limit = parseInt(req.query.limit) || 20;
    const offset = (page - 1) * limit;

    try {
        const [countRes, dataRes] = await Promise.all([
            db.query(
                `SELECT COUNT(*) AS total_count FROM transactions WHERE staff_profile_id = $1 AND category = 'STAFF_DEDUCTION'`,
                [staff_profile_id]
            ),
            db.query(
                `SELECT t.transaction_id, t.amount, t.notes AS reason, t.created_at, t.status,
                        sp.full_name AS recorded_by
                 FROM transactions t
                 LEFT JOIN staff_profiles sp ON sp.user_id = t.created_by
                 WHERE t.staff_profile_id = $1 AND t.category = 'STAFF_DEDUCTION'
                 ORDER BY t.created_at DESC
                 LIMIT $2 OFFSET $3`,
                [staff_profile_id, limit, offset]
            ),
        ]);

        return res.json({
            status: 'success',
            data: dataRes.rows,
            pagination: {
                current_page: page,
                per_page: limit,
                total_count: parseInt(countRes.rows[0].total_count),
                total_pages: Math.ceil(parseInt(countRes.rows[0].total_count) / limit),
            },
        });
    } catch (error) {
        console.error('getStaffDeductions Error:', error);
        return res.status(500).json({ status: 'error', message: 'Server error' });
    }
};

// Apply a manual bonus/salary increase to a staff member's earnings and wallet
exports.createStaffBonus = async (req, res) => {
    const { staff_profile_id } = req.params;
    const { amount, reason, date } = req.body;

    if (!amount || isNaN(amount) || Number(amount) <= 0) {
        return res.status(400).json({ status: 'error', message: 'Invalid amount' });
    }
    if (!reason || !String(reason).trim()) {
        return res.status(400).json({ status: 'error', message: 'Reason is required' });
    }

    const parsedDate = parsePaymentDate(date);
    if (parsedDate.error) return res.status(400).json({ status: 'error', message: parsedDate.error.replace('payment_date', 'date') });
    const entryAt = parsedDate.ledgerTimestamp; // null = now

    let salaryMonth;
    try { salaryMonth = toDbMonthOr(req.body.salary_month, date); }
    catch (e) { return res.status(400).json({ status: 'error', message: e.message }); }

    const client = await db.pool.connect();
    try {
        await client.query('BEGIN');

        const sel = await client.query(
            `SELECT sp.current_earnings, sp.full_name, u.mobile_number,
                    COALESCE(sw.balance, 0) AS wallet_balance
             FROM staff_profiles sp
             JOIN users u ON u.user_id = sp.user_id
             LEFT JOIN staff_wallet sw ON sw.staff_profile_id = sp.staff_profile_id
             WHERE sp.staff_profile_id = $1
             FOR UPDATE OF sp`,
            [staff_profile_id]
        );

        if (!sel.rows.length) {
            await client.query('ROLLBACK');
            return res.status(404).json({ status: 'error', message: 'Staff profile not found' });
        }

        const { current_earnings, full_name, mobile_number } = sel.rows[0];
        const bonusAmount = parseFloat(amount);
        const trimmedReason = String(reason).trim();

        const newEarnings = (parseFloat(current_earnings || 0) + bonusAmount).toFixed(2);
        await client.query(
            `UPDATE staff_profiles SET current_earnings = $1 WHERE staff_profile_id = $2`,
            [newEarnings, staff_profile_id]
        );

        await client.query(
            `INSERT INTO staff_wallet (staff_profile_id, balance, updated_at)
             VALUES ($2, $1::numeric, NOW())
             ON CONFLICT (staff_profile_id)
             DO UPDATE SET balance = staff_wallet.balance + $1::numeric, updated_at = NOW()`,
            [bonusAmount, staff_profile_id]
        );

        const insertTrans = await client.query(
            `INSERT INTO transactions (staff_profile_id, category, amount, transaction_type, notes, created_by, verified_by, status, created_at, salary_month)
             VALUES ($1, 'STAFF_BONUS', $2, 'CREDIT', $3, $4, $4, 'COMPLETED', COALESCE($5::timestamptz, NOW()), $6::date)
             RETURNING transaction_id`,
            [staff_profile_id, bonusAmount, trimmedReason, req.user.user_id, entryAt, salaryMonth]
        );
        const transaction_id = insertTrans.rows[0].transaction_id;

        await client.query(
            `INSERT INTO staff_wallet_transactions (staff_profile_id, type, amount, reason, reference_id, created_at)
             VALUES ($1, 'CREDIT', $2, 'MANUAL_BONUS', $3, COALESCE($4::timestamptz, NOW()))`,
            [staff_profile_id, bonusAmount, transaction_id, entryAt]
        );

        await client.query('COMMIT');

        try {
            const actorNameRes = await db.query('SELECT full_name FROM staff_profiles WHERE user_id = $1', [req.user.user_id]);
            const actorName = actorNameRes.rows[0]?.full_name || 'Admin';
            const actorRole = Array.isArray(req.user?.role) ? req.user.role[0] : req.user?.role;
            await logActivity({
                actorUserId: req.user.user_id,
                actorName,
                actorRole: typeof actorRole === 'string' ? actorRole.replace(/\{|\}/g, '').split(',')[0].trim() : String(actorRole),
                actionType: 'BONUS_APPLIED',
                entityType: 'STAFF',
                entityId: String(staff_profile_id),
                details: { staff_name: full_name, amount: bonusAmount, reason: trimmedReason },
            });
        } catch (logErr) {
            console.error('Activity log failed (createStaffBonus):', logErr.message);
        }

        if (mobile_number) {
            const formattedDate = new Date().toLocaleDateString('en-US', { year: 'numeric', month: 'short', day: 'numeric' });
            const formattedAmount = `Rs. ${bonusAmount.toLocaleString('en-LK', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

            try {
                await sendStaffBonusNotice(mobile_number, full_name, formattedAmount, trimmedReason, formattedDate);
            } catch (waErr) {
                console.error('WhatsApp bonus notice failed:', waErr.message);
            }

            try {
                await sendSms(mobile_number, `VCare: Dear ${full_name}, a bonus of ${formattedAmount} has been credited to your earnings. Reason: ${trimmedReason}. Date: ${formattedDate}. Contact us for queries.`, 'staff_bonus');
            } catch (smsErr) {
                console.error('SMS bonus notice failed:', smsErr.message);
            }
        }

        return res.status(201).json({ status: 'success', message: 'Bonus applied', data: { transaction_id } });

    } catch (error) {
        console.error('createStaffBonus Error:', error);
        try { await client.query('ROLLBACK'); } catch (e) { /* ignore */ }
        return res.status(500).json({ status: 'error', message: 'Server error while applying bonus' });
    } finally {
        client.release();
    }
};

// Get bonus history for a staff member
exports.getStaffBonuses = async (req, res) => {
    const { staff_profile_id } = req.params;
    const page = parseInt(req.query.page) || 1;
    const limit = parseInt(req.query.limit) || 20;
    const offset = (page - 1) * limit;

    try {
        const [countRes, dataRes] = await Promise.all([
            db.query(
                `SELECT COUNT(*) AS total_count FROM transactions WHERE staff_profile_id = $1 AND category = 'STAFF_BONUS'`,
                [staff_profile_id]
            ),
            db.query(
                `SELECT t.transaction_id, t.amount, t.notes AS reason, t.created_at, t.status,
                        sp.full_name AS recorded_by
                 FROM transactions t
                 LEFT JOIN staff_profiles sp ON sp.user_id = t.created_by
                 WHERE t.staff_profile_id = $1 AND t.category = 'STAFF_BONUS'
                 ORDER BY t.created_at DESC
                 LIMIT $2 OFFSET $3`,
                [staff_profile_id, limit, offset]
            ),
        ]);

        return res.json({
            status: 'success',
            data: dataRes.rows,
            pagination: {
                current_page: page,
                per_page: limit,
                total_count: parseInt(countRes.rows[0].total_count),
                total_pages: Math.ceil(parseInt(countRes.rows[0].total_count) / limit),
            },
        });
    } catch (error) {
        console.error('getStaffBonuses Error:', error);
        return res.status(500).json({ status: 'error', message: 'Server error' });
    }
};

// ── Admin Notes (multiple notes per staff profile) ──────────────────────────
const _actorRole = (role) => {
    const raw = Array.isArray(role) ? role[0] : role;
    return typeof raw === 'string' ? raw.replace(/\{|\}/g, '').split(',')[0].trim() : String(raw);
};
const _logNoteActivity = async (req, actionType, staffProfileId, details) => {
    try {
        const r = await db.query('SELECT full_name FROM staff_profiles WHERE user_id = $1', [req.user.user_id]);
        await logActivity({
            actorUserId: req.user.user_id,
            actorName: r.rows[0]?.full_name || 'Admin',
            actorRole: _actorRole(req.user?.role),
            actionType,
            entityType: 'STAFF',
            entityId: String(staffProfileId),
            details,
        });
    } catch (e) {
        console.error('Admin note activity log failed:', e.message);
    }
};

exports.getStaffAdminNotes = async (req, res) => {
    const { staff_profile_id } = req.params;
    try {
        const result = await db.query(
            `SELECT n.note_id, n.note, n.created_at, n.updated_at,
                    sp.full_name AS author_name
             FROM staff_admin_notes n
             LEFT JOIN staff_profiles sp ON sp.user_id = n.created_by
             WHERE n.staff_profile_id = $1
             ORDER BY n.created_at DESC`,
            [staff_profile_id]
        );
        return res.json({ status: 'success', data: result.rows });
    } catch (error) {
        console.error('getStaffAdminNotes Error:', error);
        return res.status(500).json({ status: 'error', message: 'Server error' });
    }
};

exports.createStaffAdminNote = async (req, res) => {
    const { staff_profile_id } = req.params;
    const { note } = req.body;

    if (!note || !String(note).trim()) {
        return res.status(400).json({ status: 'error', message: 'Note text is required' });
    }

    try {
        const staffRes = await db.query(
            'SELECT full_name FROM staff_profiles WHERE staff_profile_id = $1',
            [staff_profile_id]
        );
        if (!staffRes.rows.length) {
            return res.status(404).json({ status: 'error', message: 'Staff profile not found' });
        }

        const inserted = await db.query(
            `INSERT INTO staff_admin_notes (staff_profile_id, note, created_by)
             VALUES ($1, $2, $3)
             RETURNING note_id, note, created_at, updated_at`,
            [staff_profile_id, String(note).trim(), req.user.user_id]
        );

        await _logNoteActivity(req, 'STAFF_NOTE_ADDED', staff_profile_id, {
            staff_name: staffRes.rows[0].full_name, note: String(note).trim(),
        });

        return res.status(201).json({ status: 'success', data: inserted.rows[0] });
    } catch (error) {
        console.error('createStaffAdminNote Error:', error);
        return res.status(500).json({ status: 'error', message: 'Server error' });
    }
};

exports.updateStaffAdminNote = async (req, res) => {
    const { staff_profile_id, note_id } = req.params;
    const { note } = req.body;

    if (!note || !String(note).trim()) {
        return res.status(400).json({ status: 'error', message: 'Note text is required' });
    }

    try {
        const updated = await db.query(
            `UPDATE staff_admin_notes
             SET note = $1, updated_at = CURRENT_TIMESTAMP
             WHERE note_id = $2 AND staff_profile_id = $3
             RETURNING note_id, note, created_at, updated_at`,
            [String(note).trim(), note_id, staff_profile_id]
        );

        if (!updated.rows.length) {
            return res.status(404).json({ status: 'error', message: 'Note not found' });
        }

        await _logNoteActivity(req, 'STAFF_NOTE_UPDATED', staff_profile_id, { note: String(note).trim() });

        return res.json({ status: 'success', data: updated.rows[0] });
    } catch (error) {
        console.error('updateStaffAdminNote Error:', error);
        return res.status(500).json({ status: 'error', message: 'Server error' });
    }
};

exports.deleteStaffAdminNote = async (req, res) => {
    const { staff_profile_id, note_id } = req.params;
    try {
        const deleted = await db.query(
            `DELETE FROM staff_admin_notes
             WHERE note_id = $1 AND staff_profile_id = $2
             RETURNING note_id`,
            [note_id, staff_profile_id]
        );

        if (!deleted.rows.length) {
            return res.status(404).json({ status: 'error', message: 'Note not found' });
        }

        await _logNoteActivity(req, 'STAFF_NOTE_DELETED', staff_profile_id, { note_id });

        return res.json({ status: 'success', message: 'Note deleted' });
    } catch (error) {
        console.error('deleteStaffAdminNote Error:', error);
        return res.status(500).json({ status: 'error', message: 'Server error' });
    }
};

// Roles the public staff pickers may filter on (comma separated in the request).
const PUBLIC_PICKER_ROLES = ['NURSE', 'CARETAKER', 'NANNY', 'NURSING_ASSISTANT', 'PHYSIOTHERAPIST', 'COUNSELLOR'];
const parsePickerRoles = (value) => String(value || '')
    .split(',')
    .map((r) => r.trim().toUpperCase())
    .filter((r) => PUBLIC_PICKER_ROLES.includes(r));

// Get staff members by their role
exports.getStaffByRole = async (req, res) => {
    try {
        const { role } = req.params;
        const { page = 1, limit = 10, status, verification_status } = req.query;
        
        // Build WHERE clause dynamically
        const roles = parsePickerRoles(role);
        if (roles.length === 0) {
            return res.status(400).json({ status: 'error', message: 'Invalid role' });
        }
        let whereClause = ' AND u.role && $1::user_role_enum[]';
        const queryParams = [roles];
        let paramIndex = 2;

        // Public pages only list staff the admin has chosen to show on the public site.
        if (req.query.public_only === 'true') {
            whereClause += ' AND sp.show_on_public_site = true';
        }

        const search = String(req.query.search || '').trim();
        if (search) {
            queryParams.push(`%${search}%`);
            whereClause += ` AND (sp.full_name ILIKE $${paramIndex} OR sp.home_address ILIKE $${paramIndex})`;
            paramIndex++;
        }

        if (status) {
            whereClause += ` AND sp.current_status = $${paramIndex}`;
            queryParams.push(status);
            paramIndex++;
        }

        if (verification_status) {
            whereClause += ` AND sp.verification_status = $${paramIndex}`;
            queryParams.push(verification_status);
            paramIndex++;
        }

        // Pagination
        const offset = (page - 1) * limit;
        
        const countQuery = `
            SELECT COUNT(*) as total_count
            FROM staff_profiles sp
            JOIN users u ON sp.user_id = u.user_id
            WHERE 1=1 ${whereClause}
        `;

        const query = `
            SELECT 
                sp.staff_profile_id,
                sp.full_name,
                sp.qualifications,
                sp.document_urls,
                sp.home_address,
                sp.gps_coordinates,
                sp.profile_picture_url,
                sp.current_status,
                sp.verification_status,
                sp.gender,
                sp.willing_to_live_in,
                sp.willing_to_stay_at_hospital,
                sp.can_dual_book,
                sp.date_of_birth,
                sp.created_at,
                sp.location,
                sp.languages,
                CAST(sp.average_rating AS FLOAT) as average_rating,
                COALESCE(sp.total_reviews, 0) as total_reviews,
                sp.experience_level,
                u.user_id,
                u.email,
                u.mobile_number,
                u.role,
                u.is_active,
                u.is_email_verified,
                u.created_at as user_created_at
            FROM staff_profiles sp
            JOIN users u ON sp.user_id = u.user_id
            WHERE 1=1 ${whereClause}
            ORDER BY sp.created_at DESC
            LIMIT $${paramIndex} OFFSET $${paramIndex + 1}
        `;

        queryParams.push(limit, offset);

        // Execute both queries in parallel
        const [countResult, dataResult] = await Promise.all([
            db.query(countQuery, queryParams.slice(0, -2)), // Exclude limit and offset for count
            db.query(query, queryParams)
        ]);

        console.log('All fields returned:', Object.keys(dataResult.rows[0] || {}));
        console.log('Average rating present:', 'average_rating' in (dataResult.rows[0] || {}));
        const totalCount = parseInt(countResult.rows[0].total_count);
        const totalPages = Math.ceil(totalCount / limit);

        res.status(200).json({
            status: 'success',
            data: dataResult.rows,
            pagination: {
                current_page: parseInt(page),
                total_pages: totalPages,
                total_count: totalCount,
                per_page: parseInt(limit),
                has_next: page < totalPages,
                has_prev: page > 1
            }
        });

    } catch (error) {
        console.error('Get Staff by Role Error:', error);
        res.status(500).json({ 
            status: 'error',
            message: 'Server error while fetching staff members by role' 
        });
    }
};

// Get staff members by their gender
exports.getStaffByGender = async (req, res) => {
    try {
        const { gender } = req.params;
        const { page = 1, limit = 10, status, verification_status } = req.query;
        
        // Build WHERE clause dynamically
        let whereClause = ' AND sp.gender = $1';
        const queryParams = [gender];
        let paramIndex = 2;

        // Public pages only list staff the admin has chosen to show on the public site.
        if (req.query.public_only === 'true') {
            whereClause += ' AND sp.show_on_public_site = true';
        }

        const genderRoles = parsePickerRoles(req.query.role);
        if (genderRoles.length > 0) {
            queryParams.push(genderRoles);
            whereClause += ` AND u.role && $${paramIndex}::user_role_enum[]`;
            paramIndex++;
        }

        const search = String(req.query.search || '').trim();
        if (search) {
            queryParams.push(`%${search}%`);
            whereClause += ` AND (sp.full_name ILIKE $${paramIndex} OR sp.home_address ILIKE $${paramIndex})`;
            paramIndex++;
        }

        if (status) {
            whereClause += ` AND sp.current_status = $${paramIndex}`;
            queryParams.push(status);
            paramIndex++;
        }

        if (verification_status) {
            whereClause += ` AND sp.verification_status = $${paramIndex}`;
            queryParams.push(verification_status);
            paramIndex++;
        }

        // Pagination
        const offset = (page - 1) * limit;
        
        const countQuery = `
            SELECT COUNT(*) as total_count
            FROM staff_profiles sp
            JOIN users u ON sp.user_id = u.user_id
            WHERE 1=1 ${whereClause}
        `;

        const query = `
            SELECT 
                sp.staff_profile_id,
                sp.full_name,
                sp.qualifications,
                sp.document_urls,
                sp.home_address,
                sp.gps_coordinates,
                sp.profile_picture_url,
                sp.current_status,
                sp.verification_status,
                sp.gender,
                sp.willing_to_live_in,
                sp.willing_to_stay_at_hospital,
                sp.can_dual_book,
                sp.date_of_birth,
                sp.created_at,
                sp.location,
                sp.languages,
                CAST(sp.average_rating AS FLOAT) as average_rating,
                COALESCE(sp.total_reviews, 0) as total_reviews,
                sp.experience_level,
                u.user_id,
                u.email,
                u.mobile_number,
                u.role,
                u.is_active,
                u.is_email_verified,
                u.created_at as user_created_at
            FROM staff_profiles sp
            JOIN users u ON sp.user_id = u.user_id
            WHERE 1=1 ${whereClause}
            ORDER BY sp.created_at DESC
            LIMIT $${paramIndex} OFFSET $${paramIndex + 1}
        `;

        queryParams.push(limit, offset);

        // Execute both queries in parallel
        const [countResult, dataResult] = await Promise.all([
            db.query(countQuery, queryParams.slice(0, -2)), // Exclude limit and offset for count
            db.query(query, queryParams)
        ]);

        console.log('All fields returned:', Object.keys(dataResult.rows[0] || {}));
        console.log('Average rating present:', 'average_rating' in (dataResult.rows[0] || {}));
        const totalCount = parseInt(countResult.rows[0].total_count);
        const totalPages = Math.ceil(totalCount / limit);

        res.status(200).json({
            status: 'success',
            data: dataResult.rows,
            pagination: {
                current_page: parseInt(page),
                total_pages: totalPages,
                total_count: totalCount,
                per_page: parseInt(limit),
                has_next: page < totalPages,
                has_prev: page > 1
            }
        });

    } catch (error) {
        console.error('Get Staff by Gender Error:', error);
        res.status(500).json({ 
            status: 'error',
            message: 'Server error while fetching staff members by gender' 
        });
    }
};

// Get staff members who are willing to live in with clients
exports.getStaffWillingToLiveIn = async (req, res) => {
    try {
        const { page = 1, limit = 10, status, verification_status, role } = req.query;
        
        // Build WHERE clause dynamically
        let whereClause = ' AND sp.willing_to_live_in = TRUE';
        const queryParams = [];
        let paramIndex = 1;

        // Public pages only list staff the admin has chosen to show on the public site.
        if (req.query.public_only === 'true') {
            whereClause += ' AND sp.show_on_public_site = true';
        }

        const search = String(req.query.search || '').trim();
        if (search) {
            queryParams.push(`%${search}%`);
            whereClause += ` AND (sp.full_name ILIKE $${paramIndex} OR sp.home_address ILIKE $${paramIndex})`;
            paramIndex++;
        }

        if (status) {
            whereClause += ` AND sp.current_status = $${paramIndex}`;
            queryParams.push(status);
            paramIndex++;
        }

        if (verification_status) {
            whereClause += ` AND sp.verification_status = $${paramIndex}`;
            queryParams.push(verification_status);
            paramIndex++;
        }

        if (role) {
            whereClause += ` AND u.role @> ARRAY[$${paramIndex}]::user_role_enum[]`;
            queryParams.push(role);
            paramIndex++;
        }

        // Pagination
        const offset = (page - 1) * limit;
        
        const countQuery = `
            SELECT COUNT(*) as total_count
            FROM staff_profiles sp
            JOIN users u ON sp.user_id = u.user_id
            WHERE 1=1 ${whereClause}
        `;

        const query = `
            SELECT 
                sp.staff_profile_id,
                sp.full_name,
                sp.qualifications,
                sp.document_urls,
                sp.home_address,
                sp.gps_coordinates,
                sp.profile_picture_url,
                sp.current_status,
                sp.verification_status,
                sp.gender,
                sp.willing_to_live_in,
                sp.willing_to_stay_at_hospital,
                sp.can_dual_book,
                sp.date_of_birth,
                sp.created_at,
                sp.location,
                sp.languages,
                CAST(sp.average_rating AS FLOAT) as average_rating,
                COALESCE(sp.total_reviews, 0) as total_reviews,
                sp.experience_level,
                u.user_id,
                u.email,
                u.mobile_number,
                u.role,
                u.is_active,
                u.is_email_verified,
                u.created_at as user_created_at
            FROM staff_profiles sp
            JOIN users u ON sp.user_id = u.user_id
            WHERE 1=1 ${whereClause}
            ORDER BY sp.created_at DESC
            LIMIT $${paramIndex} OFFSET $${paramIndex + 1}
        `;

        queryParams.push(limit, offset);

        // Execute both queries in parallel
        const [countResult, dataResult] = await Promise.all([
            db.query(countQuery, queryParams.slice(0, -2)), // Exclude limit and offset for count
            db.query(query, queryParams)
        ]);

        console.log('All fields returned:', Object.keys(dataResult.rows[0] || {}));
        console.log('Average rating present:', 'average_rating' in (dataResult.rows[0] || {}));
        const totalCount = parseInt(countResult.rows[0].total_count);
        const totalPages = Math.ceil(totalCount / limit);

        res.status(200).json({
            status: 'success',
            data: dataResult.rows,
            pagination: {
                current_page: parseInt(page),
                total_pages: totalPages,
                total_count: totalCount,
                per_page: parseInt(limit),
                has_next: page < totalPages,
                has_prev: page > 1
            }
        });

    } catch (error) {
        console.error('Get Staff Willing to Live In Error:', error);
        res.status(500).json({ 
            status: 'error',
            message: 'Server error while fetching staff members willing to live in' 
        });
    }
};

// Get all bookings assigned to a specific staff member
exports.getStaffAssignments = async (req, res) => {
    const { staff_profile_id } = req.params;
    const { status } = req.query; // Optional: Filter by 'ACTIVE', 'COMPLETED', 'CANCELLED'

    try {
        let query = `
            SELECT 
                b.booking_id,
                b.start_date,
                b.status as booking_status,
                b.created_at as booking_date,
                NULLIF(CONCAT_WS(' ', NULLIF(p.honorific, ''), p.full_name), '') as patient_name,
                p.age as patient_age,
                p.medical_condition,
                p.residential_address as patient_address,
                p.emergency_contact_name,
                p.emergency_contact_number,
                c.primary_address as client_address,
                NULLIF(CONCAT_WS(' ', NULLIF(c.honorific, ''), c.full_name), '') AS client_name,
                u.mobile_number as client_mobile
            FROM bookings b
            JOIN patient_profiles p ON b.patient_id = p.patient_id
            JOIN client_profiles c ON b.client_id = c.client_profile_id
            JOIN users u ON c.user_id = u.user_id
            WHERE b.assigned_staff_id = $1
        `;

        const queryParams = [staff_profile_id];

        // Add Status Filter if provided
        if (status) {
            query += ` AND b.status = $2`;
            queryParams.push(status);
        }

        // Sort by newest first
        query += ` ORDER BY b.start_date DESC`;

        const result = await db.query(query, queryParams);

        // Logic Check: If patient address is null (Standard Mode), use Client Address
        const assignments = result.rows.map(row => ({
            ...row,
            final_location: row.patient_address || row.client_address // Proxy Mode vs Standard Mode
        }));

        res.status(200).json({
            status: 'success',
            count: assignments.length,
            data: assignments
        });

    } catch (error) {
        console.error('Get Staff Assignments Error:', error);
        res.status(500).json({ 
            status: 'error', 
            message: 'Server error while fetching assignments' 
        });
    }
};

// Delete a staff profile
exports.deleteStaffProfile = async (req, res) => {
    const { staff_profile_id } = req.params;

    try {
        // First check if staff member exists
        const checkQuery = `
            SELECT staff_profile_id, full_name, user_id
            FROM staff_profiles 
            WHERE staff_profile_id = $1
        `;

        const checkResult = await db.query(checkQuery, [staff_profile_id]);

        if (checkResult.rows.length === 0) {
            return res.status(404).json({ 
                status: 'error',
                message: 'Staff member not found' 
            });
        }

        const staffMember = checkResult.rows[0];

        // Check if staff member has active bookings
        const activeBookingsQuery = `
            SELECT COUNT(*) as active_bookings
            FROM bookings 
            WHERE assigned_staff_id = $1 AND status IN ('ACTIVE', 'PENDING')
        `;

        const activeBookingsResult = await db.query(activeBookingsQuery, [staff_profile_id]);
        const activeBookingsCount = parseInt(activeBookingsResult.rows[0].active_bookings);

        if (activeBookingsCount > 0) {
            return res.status(400).json({ 
                status: 'error',
                message: 'Cannot delete staff member with active bookings' 
            });
        }

        // Delete staff profile (this will cascade delete related records if properly set up)
        const deleteQuery = `
            DELETE FROM staff_profiles 
            WHERE staff_profile_id = $1
            RETURNING staff_profile_id, full_name
        `;

        const deleteResult = await db.query(deleteQuery, [staff_profile_id]);

        // Delete the associated user account entirely
        const deleteUserQuery = `
            DELETE FROM users 
            WHERE user_id = $1
        `;

        await db.query(deleteUserQuery, [staffMember.user_id]);

        res.status(200).json({
            status: 'success',
            message: 'Staff profile and associated user account deleted successfully',
            data: deleteResult.rows[0]
        });

    } catch (error) {
        console.error('Delete Staff Profile Error:', error);
        res.status(500).json({ 
            status: 'error',
            message: 'Server error while deleting staff profile' 
        });
    }
};

// Update staff profile (Admin only)
exports.updateStaffProfile = async (req, res) => {
    const { staff_profile_id } = req.params;
    const {
        full_name,
        designation,
        qualifications,
        home_address,
        location,
        gender,
        willing_to_live_in,
        willing_to_stay_at_hospital,
        date_of_birth,
        email,
        mobile_number: rawMobileNumber,
        role,
        roles: rolesRaw,
        nic_number,
        staff_code,
        experience_level,
        remove_document_urls,
        languages: languagesRaw,
        youtube_links: youtubeLinksRaw,
        secondary_phone_numbers: secondaryPhonesRaw
    } = req.body;

    // Undefined means "leave unchanged"; anything else is normalized to a deduped
    // array of {number, name}, with unparseable numbers dropped.
    const secondaryPhonesToSet = toE164ListWithNames(secondaryPhonesRaw);

    if (experience_level && !VALID_EXPERIENCE_LEVELS.includes(experience_level)) {
        return res.status(400).json({
            status: 'error',
            message: `Invalid experience level. Must be one of: ${VALID_EXPERIENCE_LEVELS.join(', ')}`
        });
    }

    if (rawMobileNumber && !isValidPhone(rawMobileNumber)) {
        return res.status(400).json({ status: 'error', message: 'Enter a valid mobile number.' });
    }
    const mobile_number = rawMobileNumber ? toE164(rawMobileNumber) : rawMobileNumber;

    // A blank NIC is the "leave unchanged" signal for the COALESCE below; a
    // non-blank one must match one of the two valid Sri Lankan NIC formats.
    if (normalizeNic(nic_number) && !isValidNic(nic_number)) {
        return res.status(400).json({ status: 'error', message: NIC_FORMAT_MESSAGE });
    }

    // Extract file URLs from multer/S3
    const uploadedDocuments = req.files && req.files.documents ? req.files.documents.map(file => file.location) : [];
    const uploadedProfilePicture = req.files && req.files.profile_picture ? req.files.profile_picture[0].location : null;
    const uploadedNicFront = getUploadedFileUrl(req.files, 'nic_front');
    const uploadedNicBack = getUploadedFileUrl(req.files, 'nic_back');
    // Grama Niladhari / Police report files become extra pages of the multi-page
    // compliance documents (services/complianceDocs.js); the old single-file columns
    // are no longer written.
    const complianceFiles = complianceFilesFromForm(req.files);
    try {
        complianceDocs.validateFormFiles(complianceFiles);
    } catch (e) {
        return res.status(e.status || 400).json({ status: 'error', message: e.message });
    }

    try {
        // Validate staff exists
        const existingQuery = `
            SELECT staff_profile_id, user_id, profile_picture_url, document_urls,
                   nic_front_url, nic_back_url, grama_niladhari_url, police_report_url
            FROM staff_profiles
            WHERE staff_profile_id = $1
        `;

        const existingResult = await db.query(existingQuery, [staff_profile_id]);

        if (existingResult.rows.length === 0) {
            return res.status(404).json({
                status: 'error',
                message: 'Staff member not found'
            });
        }

        const existingStaff = existingResult.rows[0];

        // A city picked from the master list wins over the free-text `location`;
        // when none is sent the city (and location) are left as they were.
        let city;
        try {
            city = await resolveCity(req.body.city_id);
        } catch (cityError) {
            return res.status(cityError.status || 400).json({ status: 'error', message: cityError.message });
        }

        // Validate required fields if provided
        if (full_name === '' || designation === '' || gender === '' || date_of_birth === '') {
            return res.status(400).json({
                status: 'error',
                message: 'Required fields cannot be empty'
            });
        }

        // Validate and set role(s) if provided. `roles` (JSON array, e.g. from a
        // multi-select) takes priority over the legacy single `role` field, which
        // some older callers still send.
        let rolesToSet = null;
        if (rolesRaw !== undefined) {
            try {
                rolesToSet = JSON.parse(rolesRaw);
            } catch {
                return res.status(400).json({ status: 'error', message: 'Invalid roles payload.' });
            }
            if (!Array.isArray(rolesToSet) || rolesToSet.length === 0) {
                return res.status(400).json({ status: 'error', message: 'At least one role must be selected.' });
            }
            rolesToSet = rolesToSet.map(r => String(r).toUpperCase());
        } else if (role) {
            rolesToSet = [role.toUpperCase()];
        }

        if (rolesToSet) {
            const validRoles = ['NURSE', 'NANNY', 'CARETAKER', 'COORDINATOR', 'NURSING_ASSISTANT', 'PHYSIOTHERAPIST', 'COUNSELLOR'];
            const invalidRole = rolesToSet.find(r => !validRoles.includes(r));

            if (invalidRole) {
                return res.status(400).json({
                    status: 'error',
                    message: `Invalid role "${invalidRole}". Must be one of: ${validRoles.join(', ')}`
                });
            }

            const updateUserRoleQuery = `
                UPDATE users
                SET role = $1::user_role_enum[]
                WHERE user_id = $2
            `;
            await db.query(updateUserRoleQuery, [rolesToSet, existingStaff.user_id]);
        }

        // Languages and YouTube links arrive as JSON-array strings (JSON.stringify'd
        // arrays), same pattern as `roles` above. Undefined means "leave unchanged".
        let languagesToSet = null;
        if (languagesRaw !== undefined) {
            try {
                languagesToSet = JSON.parse(languagesRaw);
            } catch {
                return res.status(400).json({ status: 'error', message: 'Invalid languages payload.' });
            }
            if (!Array.isArray(languagesToSet)) {
                return res.status(400).json({ status: 'error', message: 'Languages must be an array.' });
            }
            languagesToSet = languagesToSet.map(l => String(l).trim()).filter(Boolean);
        }

        let youtubeLinksToSet = null;
        if (youtubeLinksRaw !== undefined) {
            try {
                youtubeLinksToSet = JSON.parse(youtubeLinksRaw);
            } catch {
                return res.status(400).json({ status: 'error', message: 'Invalid youtube_links payload.' });
            }
            if (!Array.isArray(youtubeLinksToSet)) {
                return res.status(400).json({ status: 'error', message: 'YouTube links must be an array.' });
            }
            youtubeLinksToSet = youtubeLinksToSet.map(l => String(l).trim()).filter(Boolean);
        }

        // Validate date format if provided
        if (date_of_birth) {
            const dateRegex = /^\d{4}-\d{2}-\d{2}$/;
            if (!dateRegex.test(date_of_birth)) {
                return res.status(400).json({
                    status: 'error',
                    message: 'Invalid date format. Use YYYY-MM-DD'
                });
            }
        }

        // Validate gender if provided
        if (gender) {
            const validGenders = ['MALE', 'FEMALE', 'OTHER'];
            if (!validGenders.includes(gender.toUpperCase())) {
                return res.status(400).json({
                    status: 'error',
                    message: 'Invalid gender. Must be MALE, FEMALE, or OTHER'
                });
            }
        }

        // Validate staff_code uniqueness if changing it
        if (staff_code !== undefined && String(staff_code).trim() === '') {
            return res.status(400).json({ status: 'error', message: 'Staff code cannot be empty' });
        }
        if (staff_code) {
            const codeConflict = await db.query(
                'SELECT 1 FROM staff_profiles WHERE staff_code = $1 AND staff_profile_id <> $2',
                [String(staff_code).trim(), staff_profile_id]
            );
            if (codeConflict.rows.length > 0) {
                return res.status(409).json({ status: 'error', message: 'This staff code is already in use by another staff member.' });
            }
        }

        // Update login credentials on the users table if email / mobile provided
        if (email || mobile_number) {
            const userConflict = await db.query(
                'SELECT user_id FROM users WHERE (email = $1 OR mobile_number = $2) AND user_id <> $3',
                [email || null, mobile_number || null, existingStaff.user_id]
            );
            if (userConflict.rows.length > 0) {
                return res.status(409).json({ status: 'error', message: 'Another user already has this email or mobile number.' });
            }
            await db.query(
                `UPDATE users
                 SET email = COALESCE($1, email), mobile_number = COALESCE($2, mobile_number)
                 WHERE user_id = $3`,
                [email || null, mobile_number || null, existingStaff.user_id]
            );
        }

        // Prepare document URLs - start from existing, drop any explicitly removed, then append newly uploaded ones
        let baseDocumentUrls = Array.isArray(existingStaff.document_urls) ? existingStaff.document_urls : [];
        if (remove_document_urls) {
            try {
                const toRemove = JSON.parse(remove_document_urls);
                if (Array.isArray(toRemove) && toRemove.length > 0) {
                    baseDocumentUrls = baseDocumentUrls.filter(url => !toRemove.includes(url));
                }
            } catch { /* ignore malformed payload, keep existing docs */ }
        }
        const finalDocumentUrls = [...baseDocumentUrls, ...uploadedDocuments];

        // Prepare profile picture - use new one if uploaded, otherwise keep existing
        const finalProfilePicture = uploadedProfilePicture || existingStaff.profile_picture_url;
        const finalNicFront = uploadedNicFront || existingStaff.nic_front_url;
        const finalNicBack = uploadedNicBack || existingStaff.nic_back_url;

        // Update staff profile.
        // `completeness` mirrors the fields WorkerRegistrationPage.jsx's isFormValid()
        // treats as required (minus mobile_number, which is NOT NULL on `users` already;
        // grama_niladhari/police_report, which aren't collected on that form; and
        // supporting documents, which admins don't need to chase for migration purposes).
        // It's computed once via a CTE and reused for both status flips below so a
        // PENDING_MIGRATION record only clears once every one of those fields is filled in.
        const updateQuery = `
            WITH completeness AS (
                SELECT (
                    COALESCE($2, full_name) IS NOT NULL
                    AND COALESCE($3, designation) IS NOT NULL
                    AND COALESCE($4, qualifications) IS NOT NULL
                    AND COALESCE($6, home_address) IS NOT NULL
                    AND COALESCE($7, location) IS NOT NULL
                    AND COALESCE($8, profile_picture_url) IS NOT NULL
                    AND COALESCE($9, gender) IS NOT NULL
                    AND COALESCE($11, date_of_birth) IS NOT NULL
                    AND COALESCE($13, nic_number) IS NOT NULL
                    AND COALESCE($14, nic_front_url) IS NOT NULL
                    AND COALESCE($15, nic_back_url) IS NOT NULL
                ) AS is_complete
                FROM staff_profiles
                WHERE staff_profile_id = $1
            )
            UPDATE staff_profiles
            SET
                full_name = COALESCE($2, full_name),
                designation = COALESCE($3, designation),
                qualifications = COALESCE($4, qualifications),
                document_urls = $5,
                home_address = COALESCE($6, home_address),
                location = COALESCE($7, location),
                profile_picture_url = COALESCE($8, profile_picture_url),
                gender = COALESCE($9, gender),
                willing_to_live_in = COALESCE($10, willing_to_live_in),
                date_of_birth = COALESCE($11, date_of_birth),
                staff_code = COALESCE($12, staff_code),
                nic_number = COALESCE($13, nic_number),
                nic_front_url = COALESCE($14, nic_front_url),
                nic_back_url = COALESCE($15, nic_back_url),
                grama_niladhari_url = COALESCE($16, grama_niladhari_url),
                police_report_url = COALESCE($17, police_report_url),
                experience_level = COALESCE($18, experience_level),
                languages = COALESCE($19, languages),
                youtube_links = COALESCE($20, youtube_links),
                secondary_phone_numbers = COALESCE($21::jsonb, secondary_phone_numbers),
                city_id = COALESCE($22, city_id),
                willing_to_stay_at_hospital = COALESCE($23, willing_to_stay_at_hospital),
                onboarding_status = CASE
                    WHEN onboarding_status = 'PENDING_MIGRATION'
                     AND (SELECT is_complete FROM completeness)
                    THEN 'ACTIVE'
                    ELSE onboarding_status
                END,
                current_status = CASE
                    WHEN onboarding_status = 'PENDING_MIGRATION'
                     AND current_status = 'UNAVAILABLE'
                     AND (SELECT is_complete FROM completeness)
                    THEN 'AVAILABLE'
                    ELSE current_status
                END
            WHERE staff_profile_id = $1
            RETURNING
                staff_profile_id,
                staff_code,
                nic_number,
                nic_front_url,
                nic_back_url,
                user_id,
                full_name,
                designation,
                qualifications,
                document_urls,
                home_address,
                location,
                city_id,
                profile_picture_url,
                gender,
                willing_to_live_in,
                willing_to_stay_at_hospital,
                date_of_birth,
                grama_niladhari_url,
                police_report_url,
                current_status,
                verification_status,
                onboarding_status,
                experience_level,
                languages,
                youtube_links,
                secondary_phone_numbers,
                created_at
        `;

        const updateValues = [
            staff_profile_id,
            full_name || null,
            designation || null,
            qualifications || null,
            finalDocumentUrls,
            home_address || null,
            city ? city.name : (location || null),
            finalProfilePicture || null,
            gender ? gender.toUpperCase() : null,
            willing_to_live_in !== undefined ? willing_to_live_in : null,
            date_of_birth || null,
            staff_code ? String(staff_code).trim() : null,
            normalizeNic(nic_number),
            finalNicFront || null,
            finalNicBack || null,
            null, // grama_niladhari_url: legacy, kept as is
            null, // police_report_url: legacy, kept as is
            experience_level || null,
            languagesToSet,
            youtubeLinksToSet,
            secondaryPhonesToSet === null ? null : JSON.stringify(secondaryPhonesToSet),
            city ? city.city_id : null,
            willing_to_stay_at_hospital !== undefined && willing_to_stay_at_hospital !== ''
                ? (willing_to_stay_at_hospital === true || willing_to_stay_at_hospital === 'true')
                : null
        ];

        const result = await db.query(updateQuery, updateValues);

        let complianceError = null;
        if (complianceFiles.GRAMA_NILADHARI.length || complianceFiles.POLICE_REPORT.length) {
            complianceError = await addComplianceFormFiles(req, { kind: 'staff', id: staff_profile_id, name: result.rows[0].full_name }, complianceFiles);
        }

        // Get updated user info
        const userQuery = `
            SELECT user_id, email, mobile_number, role
            FROM users 
            WHERE user_id = $1
        `;

        const userResult = await db.query(userQuery, [existingStaff.user_id]);
        const user = userResult.rows[0];

        try {
            const actorNameRes = await db.query('SELECT full_name FROM staff_profiles WHERE user_id = $1', [req.user.user_id]);
            const actorName = actorNameRes.rows[0]?.full_name || 'Admin';
            const actorRole = Array.isArray(req.user?.role) ? req.user.role[0] : req.user?.role;
            await logActivity({
                actorUserId: req.user.user_id,
                actorName,
                actorRole: typeof actorRole === 'string' ? actorRole.replace(/\{|\}/g, '').split(',')[0].trim() : String(actorRole),
                actionType: 'STAFF_PROFILE_UPDATED',
                entityType: 'STAFF',
                entityId: String(staff_profile_id),
                details: { staff_name: result.rows[0].full_name, updated_fields: Object.keys(req.body) },
            });
        } catch (logErr) {
            console.error('Activity log failed (updateStaffProfile):', logErr.message);
        }

        res.status(200).json({
            status: 'success',
            message: complianceError
                ? `Staff profile updated, but the documents were not added: ${complianceError}`
                : 'Staff profile updated successfully',
            compliance_error: complianceError,
            data: {
                ...result.rows[0],
                user_info: {
                    user_id: user.user_id,
                    email: user.email,
                    mobile_number: user.mobile_number,
                    role: user.role
                }
            }
        });

    } catch (error) {
        console.error('Update Staff Profile Error:', error);
        if (error.code === '23505') {
            return res.status(409).json({
                status: 'error',
                message: 'A staff member or user with this staff code, email or mobile number already exists.'
            });
        }
        res.status(500).json({
            status: 'error',
            message: 'Server error while updating staff profile'
        });
    }
};

// Create staff profile manually (Admin only)
exports.createStaffProfile = async (req, res) => {
    const {
        user_id,
        full_name,
        designation,
        qualifications,
        document_urls,
        home_address,
        location,
        gps_coordinates,
        gender,
        willing_to_live_in,
        willing_to_stay_at_hospital,
        date_of_birth,
        email,
        mobile_number: rawMobileNumber,
        role,
        nic_number,
        staff_code,
        experience_level,
        admin_remarks,
        recruiter_id,
        languages: languagesRaw,
        youtube_links: youtubeLinksRaw,
        secondary_phone_numbers: secondaryPhonesRaw
    } = req.body;

    const createSecondaryPhones = toE164ListWithNames(secondaryPhonesRaw) || [];

    let createLanguages = [];
    if (languagesRaw !== undefined) {
        try {
            const parsed = JSON.parse(languagesRaw);
            if (Array.isArray(parsed)) createLanguages = parsed.map(l => String(l).trim()).filter(Boolean);
        } catch { /* ignore malformed payload, keep empty */ }
    }
    let createYoutubeLinks = [];
    if (youtubeLinksRaw !== undefined) {
        try {
            const parsed = JSON.parse(youtubeLinksRaw);
            if (Array.isArray(parsed)) createYoutubeLinks = parsed.map(l => String(l).trim()).filter(Boolean);
        } catch { /* ignore malformed payload, keep empty */ }
    }

    // Extract file URLs from multer/S3
    const uploadedDocuments = req.files && req.files.documents ? req.files.documents.map(file => file.location) : [];
    const uploadedProfilePicture = req.files && req.files.profile_picture ? req.files.profile_picture[0].location : null;
    const uploadedNicFront = req.files && req.files.nic_front ? req.files.nic_front[0].location : null;
    const uploadedNicBack = req.files && req.files.nic_back ? req.files.nic_back[0].location : null;
    // Grama Niladhari / Police report: up to 5 pages each, stored as compliance
    // document pages after the profile is created.
    const complianceFiles = complianceFilesFromForm(req.files);
    try {
        complianceDocs.validateFormFiles(complianceFiles);
    } catch (e) {
        return res.status(e.status || 400).json({ status: 'error', message: e.message });
    }

    try {
        // Validate required fields
        if (!full_name || !gender) {
            return res.status(400).json({
                status: 'error',
                message: 'Missing required fields: full_name, gender'
            });
        }

        // Validate and set role (default to NURSE if not provided)
        const userRole = role ? [role.toUpperCase()] : ['NURSE'];
        const validRoles = ['NURSE', 'NANNY', 'CARETAKER', 'COORDINATOR', 'NURSING_ASSISTANT', 'PHYSIOTHERAPIST', 'COUNSELLOR'];

        if (!validRoles.includes(userRole[0])) {
            return res.status(400).json({
                status: 'error',
                message: 'Invalid role. Must be one of: NURSE, NANNY, CARETAKER, COORDINATOR, NURSING_ASSISTANT, PHYSIOTHERAPIST, COUNSELLOR'
            });
        }

        // Always create new user for staff profile creation (Admin only).
        // Mobile number is the login username, so it is the only required contact field;
        // email is optional.
        if (!rawMobileNumber) {
            return res.status(400).json({
                status: 'error',
                message: 'Mobile number is required for staff profile creation'
            });
        }
        if (!isValidPhone(rawMobileNumber)) {
            return res.status(400).json({
                status: 'error',
                message: 'Enter a valid mobile number.'
            });
        }
        const mobile_number = toE164(rawMobileNumber);

        // NIC is optional on admin proxy-create, but a supplied one must be well formed.
        if (normalizeNic(nic_number) && !isValidNic(nic_number)) {
            return res.status(400).json({
                status: 'error',
                message: NIC_FORMAT_MESSAGE
            });
        }
        const finalEmail = email && String(email).trim() ? String(email).trim() : null;

        // Optional on proxy-create, but a supplied city must come from the master
        // list. Resolved before the user row is created so a bad city_id can't leave
        // an orphaned user behind.
        let city;
        try {
            city = await resolveCity(req.body.city_id);
        } catch (cityError) {
            return res.status(cityError.status || 400).json({ status: 'error', message: cityError.message });
        }

        // Check if user already exists by mobile (or email, when one was provided)
        const userCheckResult = await db.query(
            `SELECT user_id, email, mobile_number
             FROM users
             WHERE mobile_number = $1 OR ($2::text IS NOT NULL AND email = $2)`,
            [mobile_number, finalEmail]
        );

        if (userCheckResult.rows.length > 0) {
            return res.status(400).json({
                status: 'error',
                message: 'User with this email or mobile number already exists'
            });
        }

        // Enforce staff_code uniqueness server-side
        if (staff_code) {
            const codeCheck = await db.query(
                'SELECT 1 FROM staff_profiles WHERE staff_code = $1',
                [String(staff_code).trim()]
            );
            if (codeCheck.rows.length > 0) {
                return res.status(409).json({
                    status: 'error',
                    message: 'This staff code is already assigned to another staff member.'
                });
            }
        }

        // Generate temporary password
        const tempPassword = Math.random().toString(36).slice(-8);
        const bcrypt = require('bcryptjs');
        const hashedPassword = await bcrypt.hash(tempPassword, 12);

        // Create new user
        const createUserQuery = `
            INSERT INTO users (email, password_hash, mobile_number, role, is_email_verified)
            VALUES ($1, $2, $3, $4::user_role_enum[], true)
            RETURNING user_id, email, mobile_number, role
        `;

        const userResult = await db.query(createUserQuery, [finalEmail, hashedPassword, mobile_number, userRole]);
        const user = userResult.rows[0];
        const finalUserId = user.user_id;

        // Check if staff profile already exists for this user
        const existingProfileQuery = `
            SELECT staff_profile_id
            FROM staff_profiles 
            WHERE user_id = $1
        `;

        const existingResult = await db.query(existingProfileQuery, [finalUserId]);

        if (existingResult.rows.length > 0) {
            return res.status(400).json({
                status: 'error',
                message: 'Staff profile already exists for this user'
            });
        }

        // Validate date format, if provided
        const dateRegex = /^\d{4}-\d{2}-\d{2}$/;
        if (date_of_birth && !dateRegex.test(date_of_birth)) {
            return res.status(400).json({
                status: 'error',
                message: 'Invalid date format. Use YYYY-MM-DD'
            });
        }

        // Validate gender
        const validGenders = ['MALE', 'FEMALE', 'OTHER'];
        if (!validGenders.includes(gender.toUpperCase())) {
            return res.status(400).json({
                status: 'error',
                message: 'Invalid gender. Must be MALE, FEMALE, or OTHER'
            });
        }

        // Use uploaded documents if available, otherwise use empty array
        const finalDocumentUrls = uploadedDocuments.length > 0 ? uploadedDocuments : [];

        // Insert new staff profile
        const insertQuery = `
            INSERT INTO staff_profiles (
                user_id,
                full_name,
                designation,
                qualifications,
                document_urls,
                home_address,
                location,
                profile_picture_url,
                nic_number,
                nic_front_url,
                nic_back_url,
                gender,
                willing_to_live_in,
                date_of_birth,
                staff_code,
                experience_level,
                admin_remarks,
                grama_niladhari_url,
                police_report_url,
                languages,
                youtube_links,
                secondary_phone_numbers,
                city_id,
                willing_to_stay_at_hospital,
                current_status,
                verification_status,
                created_at
            ) VALUES (
                $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22::jsonb, $23, $24, 'AVAILABLE', 'VERIFIED', NOW()
            )
            RETURNING
                staff_profile_id,
                staff_code,
                experience_level,
                admin_remarks,
                grama_niladhari_url,
                police_report_url,
                languages,
                youtube_links,
                secondary_phone_numbers,
                user_id,
                full_name,
                designation,
                qualifications,
                document_urls,
                home_address,
                location,
                city_id,
                profile_picture_url,
                nic_number,
                nic_front_url,
                nic_back_url,
                gender,
                willing_to_live_in,
                willing_to_stay_at_hospital,
                date_of_birth,
                current_status,
                verification_status,
                created_at
        `;

        const insertValues = [
            finalUserId,
            full_name,
            designation || null,
            qualifications || null,
            finalDocumentUrls.length > 0 ? finalDocumentUrls : null,
            home_address || null,
            city ? city.name : (location || null),
            uploadedProfilePicture || null,
            normalizeNic(nic_number),
            uploadedNicFront || null,
            uploadedNicBack || null,
            gender.toUpperCase(),
            willing_to_live_in || false,
            date_of_birth || null,
            staff_code ? String(staff_code).trim() : null,
            experience_level || null,
            admin_remarks || null,
            null, // grama_niladhari_url: legacy, see compliance pages below
            null, // police_report_url: legacy, see compliance pages below
            createLanguages,
            createYoutubeLinks,
            JSON.stringify(createSecondaryPhones),
            city ? city.city_id : null,
            willing_to_stay_at_hospital === true || willing_to_stay_at_hospital === 'true'
        ];

        const result = await db.query(insertQuery, insertValues);

        let complianceError = null;
        if (complianceFiles.GRAMA_NILADHARI.length || complianceFiles.POLICE_REPORT.length) {
            complianceError = await addComplianceFormFiles(req, { kind: 'staff', id: result.rows[0].staff_profile_id, name: result.rows[0].full_name }, complianceFiles);
        }

        // Activity log (non-fatal)
        try {
            const actorRole = Array.isArray(req.user.role) ? req.user.role[0] : req.user.role;
            const actorNameResult = await db.query('SELECT full_name FROM staff_profiles WHERE user_id = $1', [req.user.user_id]);
            const actorName = actorNameResult.rows[0]?.full_name || 'Admin';
            await logActivity({
                actorUserId: req.user.user_id,
                actorName,
                actorRole: typeof actorRole === 'string' ? actorRole.replace(/\{|\}/g, '').split(',')[0].trim() : String(actorRole),
                actionType: 'STAFF_PROFILE_CREATED',
                entityType: 'STAFF_PROFILE',
                entityId: String(result.rows[0].staff_profile_id),
                details: { full_name, email, mobile_number, designation, role: userRole }
            });
        } catch (logErr) {
            console.error('Activity log failed (createStaffProfile):', logErr.message);
        }

        // Credit the recruiter who brought this hire in, if one was selected (non-fatal).
        if (recruiter_id) {
            try {
                await creditRecruiterForStaff(db, {
                    staff_profile_id: result.rows[0].staff_profile_id,
                    recruiter_id,
                    assigned_by: req.user.user_id
                });
            } catch (recruiterErr) {
                console.error('Recruiter crediting failed (createStaffProfile):', recruiterErr.message);
            }
        }

        // Send WhatsApp notification with the login credentials (mobile number is the username)
        sendStaffAccountCreated(mobile_number, full_name, mobile_number, tempPassword)
            .catch((err) => console.error('Staff account WhatsApp failed:', err.message));

        res.status(201).json({
            status: 'success',
            message: complianceError
                ? `Staff profile created, but the documents were not added: ${complianceError}`
                : 'Staff profile created successfully',
            compliance_error: complianceError,
            data: {
                ...result.rows[0],
                tempPassword,
                user_info: {
                    user_id: user.user_id,
                    email: user.email,
                    mobile_number: user.mobile_number,
                    role: user.role
                }
            }
        });

    } catch (error) {
        console.error('Create Staff Profile Error:', error);
        
        // Handle specific database errors
        if (error.code === '23503') {
            return res.status(400).json({
                status: 'error',
                message: 'Foreign key violation: user_id does not exist'
            });
        }

        if (error.code === '23505') {
            return res.status(400).json({
                status: 'error',
                message: 'Duplicate entry: staff profile already exists for this user'
            });
        }

        res.status(500).json({
            status: 'error',
            message: 'Server error while creating staff profile'
        });
    }
};

// Total earnings breakdown: all STAFF_SALARY credits grouped by booking with full booking context
exports.getTotalEarningsBreakdown = async (req, res) => {
    const { staff_profile_id } = req.params;

    try {
        const profileRes = await db.query(
            `SELECT sp.full_name FROM staff_profiles sp WHERE sp.staff_profile_id = $1`,
            [staff_profile_id]
        );
        if (profileRes.rows.length === 0) {
            return res.status(404).json({ status: 'error', message: 'Staff not found' });
        }
        const staff_name = profileRes.rows[0].full_name;

        // Summary totals
        const earnedRows = (await getSalaryBreakdown(db, staff_profile_id))
            .filter(r => Number(r.total_salary_earned) !== 0);
        const summaryRes = { rows: [{
            total_earned: await getSalaryEarnedTotal(db, staff_profile_id),
            total_bookings: new Set(earnedRows.map(r => r.booking_id)).size,
            total_days_credited: earnedRows.reduce((n, r) => n + r.days_worked, 0),
        }] };

        // One row per assignment, most recently worked first
        const breakdownRes = { rows: earnedRows.map(r => ({
            ...r,
            assignment_status: r.status,
            total_earned_from_booking: r.total_salary_earned,
            days_credited: r.days_worked,
            first_earning_date: r.daily_entries[0]?.date,
            last_earning_date: r.daily_entries[r.daily_entries.length - 1]?.date,
            daily_entries: undefined,
        })).sort((x, y) => String(y.last_earning_date).localeCompare(String(x.last_earning_date))) };

        return res.status(200).json({
            status: 'success',
            data: {
                staff_name,
                summary: {
                    total_earned: parseFloat(summaryRes.rows[0].total_earned || 0),
                    total_bookings: parseInt(summaryRes.rows[0].total_bookings || 0),
                    total_days_credited: parseInt(summaryRes.rows[0].total_days_credited || 0),
                },
                bookings: breakdownRes.rows
            }
        });

    } catch (error) {
        console.error('getTotalEarningsBreakdown Error:', error);
        return res.status(500).json({ status: 'error', message: 'Server error while fetching total earnings breakdown' });
    }
};

// Current earnings breakdown: full ledger (earnings + payouts with running balance) + approved advances
exports.getCurrentEarningsBreakdown = async (req, res) => {
    const { staff_profile_id } = req.params;
    const page = parseInt(req.query.page) || 1;
    const limit = parseInt(req.query.limit) || 50;
    const offset = (page - 1) * limit;

    try {
        const profileRes = await db.query(
            `SELECT sp.full_name, sp.current_earnings FROM staff_profiles sp WHERE sp.staff_profile_id = $1`,
            [staff_profile_id]
        );
        if (profileRes.rows.length === 0) {
            return res.status(404).json({ status: 'error', message: 'Staff not found' });
        }
        const { full_name: staff_name, current_earnings } = profileRes.rows[0];

        // Summary
        const summaryRes = await db.query(`
            SELECT
                COALESCE(SUM(CASE WHEN category = 'STAFF_SALARY' THEN CASE WHEN transaction_type = 'DEBIT' THEN -amount ELSE amount END ELSE 0 END), 0) AS total_earned,
                COALESCE(SUM(CASE WHEN category = 'STAFF_SALARY_PAID' AND transaction_type = 'DEBIT'  THEN amount ELSE 0 END), 0) AS total_paid_out
            FROM transactions
            WHERE staff_profile_id = $1
              AND (category = 'STAFF_SALARY' OR category = 'STAFF_SALARY_PAID')
              AND status = 'COMPLETED'
        `, [staff_profile_id]);

        const advanceSumRes = await db.query(`
            SELECT COALESCE(SUM(amount_requested), 0) AS total_advances_approved
            FROM staff_advances
            WHERE staff_profile_id = $1 AND status = 'APPROVED'
        `, [staff_profile_id]);

        // Count for pagination
        const countRes = await db.query(`
            SELECT COUNT(*) AS total_count
            FROM transactions
            WHERE staff_profile_id = $1
              AND (category = 'STAFF_SALARY' OR category = 'STAFF_SALARY_PAID')
              AND status = 'COMPLETED'
        `, [staff_profile_id]);
        const totalCount = parseInt(countRes.rows[0].total_count || 0);

        // Ledger with running balance (window function computed ASC, returned in DESC order)
        const ledgerRes = await db.query(`
            SELECT *
            FROM (
                SELECT
                    t.transaction_id,
                    t.booking_id,
                    t.category,
                    t.amount,
                    t.transaction_type,
                    t.payment_method,
                    t.reference_number,
                    t.notes,
                    t.created_at,
                    ${transactionEditColumns('t')},
                    SUM(
                        CASE WHEN t.transaction_type = 'CREDIT' THEN t.amount ELSE -t.amount END
                    ) OVER (
                        ORDER BY t.created_at ASC, t.transaction_id ASC
                        ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW
                    ) AS running_balance,
                    b.service_type,
                    b.service_model,
                    NULLIF(CONCAT_WS(' ', NULLIF(c.honorific, ''), c.full_name), '') AS client_name,
                    NULLIF(CONCAT_WS(' ', NULLIF(p.honorific, ''), p.full_name), '')                          AS patient_name,
                    b.client_id, b.patient_id,
                    spt.notes                            AS payout_notes,
                    spt.paid_at,
                    u_payer.email                        AS paid_by_email,
                    ba.account_nickname                  AS company_account_name,
                    sba.bank_name                        AS staff_bank_name,
                    sba.account_number                   AS staff_account_number
                FROM transactions t
                LEFT JOIN bookings b ON t.booking_id = b.booking_id
                LEFT JOIN client_profiles c ON b.client_id = c.client_profile_id
                LEFT JOIN patient_profiles p ON b.patient_id = p.patient_id
                LEFT JOIN staff_payments_tracking spt ON spt.transaction_id = t.transaction_id
                LEFT JOIN users u_payer ON spt.paid_by = u_payer.user_id
                LEFT JOIN bank_accounts ba ON spt.company_bank_account_id = ba.account_id
                LEFT JOIN staff_bank_accounts sba ON spt.staff_bank_account_id = sba.staff_bank_account_id
                WHERE t.staff_profile_id = $1
                  AND (t.category = 'STAFF_SALARY' OR t.category = 'STAFF_SALARY_PAID')
                  AND t.status = 'COMPLETED'
            ) ledger
            ORDER BY created_at DESC, transaction_id DESC
            LIMIT $2 OFFSET $3
        `, [staff_profile_id, limit, offset]);

        // Approved advances for this staff member
        const advancesRes = await db.query(`
            SELECT
                advance_id,
                amount_requested,
                status,
                requested_at,
                approved_at,
                reviewed_by_name,
                is_over_advance,
                over_advance_reason
            FROM staff_advances
            WHERE staff_profile_id = $1 AND status = 'APPROVED'
            ORDER BY approved_at DESC
        `, [staff_profile_id]);

        return res.status(200).json({
            status: 'success',
            data: {
                staff_name,
                summary: {
                    current_earnings: parseFloat(current_earnings || 0),
                    total_earned: parseFloat(summaryRes.rows[0].total_earned || 0),
                    total_paid_out: parseFloat(summaryRes.rows[0].total_paid_out || 0),
                    total_advances_approved: parseFloat(advanceSumRes.rows[0].total_advances_approved || 0),
                },
                ledger: ledgerRes.rows,
                advances: advancesRes.rows,
                pagination: {
                    current_page: page,
                    per_page: limit,
                    total_count: totalCount,
                    total_pages: Math.ceil(totalCount / limit)
                }
            }
        });

    } catch (error) {
        console.error('getCurrentEarningsBreakdown Error:', error);
        return res.status(500).json({ status: 'error', message: 'Server error while fetching current earnings breakdown' });
    }
};

// Public staff directory: server-side search, role/status filters and pagination.
// Only exposes fields safe for public display (no contact details, NIC or documents).
exports.getPublicStaffDirectory = async (req, res) => {
    try {
        const PUBLIC_ROLES = ['CARETAKER', 'NURSE', 'NANNY', 'NURSING_ASSISTANT', 'PHYSIOTHERAPIST', 'COUNSELLOR'];
        const { search = '', role = '', status = '', sort = 'rating' } = req.query;
        const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
        const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 20, 1), 50);

        const params = [PUBLIC_ROLES];
        let where = `u.is_active = true
            AND sp.portal_access_disabled = false
            AND sp.show_on_public_site = true
            AND u.role && $1::user_role_enum[]`;

        if (PUBLIC_ROLES.includes(role)) {
            params.push(role);
            where += ` AND u.role @> ARRAY[$${params.length}]::user_role_enum[]`;
        }

        if (status) {
            params.push(String(status).toLowerCase());
            where += ` AND LOWER(REPLACE(sp.current_status, '_', ' ')) = $${params.length}`;
        }

        const trimmed = String(search).trim();
        if (trimmed) {
            // Mobile numbers are stored as E.164 (+94...); accept local 0-prefixed input too.
            const digits = trimmed.replace(/\D/g, '');
            let phoneVariant = null;
            if (/^[0-9+\s-]+$/.test(trimmed) && digits.length >= 7) {
                if (digits.startsWith('0')) phoneVariant = `94${digits.slice(1)}`;
                else if (digits.startsWith('94')) phoneVariant = `0${digits.slice(2)}`;
            }
            params.push(`%${trimmed}%`);
            const p = params.length;
            let clause = `sp.full_name ILIKE $${p} OR sp.staff_code ILIKE $${p} OR u.mobile_number ILIKE $${p}`;
            // "EMP0014" / "EMP 0014" should find "EMP-0014"
            const empMatch = trimmed.match(/^emp\s*-?\s*(\d+)$/i);
            if (empMatch) {
                params.push(`%EMP-${empMatch[1]}%`);
                clause += ` OR sp.staff_code ILIKE $${params.length}`;
            }
            if (phoneVariant) {
                params.push(`%${phoneVariant}%`);
                clause += ` OR u.mobile_number ILIKE $${params.length}`;
            }
            where += ` AND (${clause})`;
        }

        const orderBy = sort === 'name'
            ? 'sp.full_name ASC, sp.staff_profile_id'
            : 'COALESCE(sp.average_rating, 0) DESC, COALESCE(sp.total_reviews, 0) DESC, sp.full_name ASC, sp.staff_profile_id';

        const baseFrom = `FROM staff_profiles sp JOIN users u ON sp.user_id = u.user_id`;

        const [countRes, dataRes, availableRes] = await Promise.all([
            db.query(`SELECT COUNT(*) AS total ${baseFrom} WHERE ${where}`, params),
            db.query(
                `SELECT
                    sp.staff_profile_id,
                    sp.full_name,
                    sp.staff_code,
                    sp.designation,
                    sp.location,
                    sp.profile_picture_url,
                    sp.current_status,
                    CAST(sp.average_rating AS FLOAT) AS average_rating,
                    COALESCE(sp.total_reviews, 0) AS total_reviews,
                    u.role
                 ${baseFrom}
                 WHERE ${where}
                 ORDER BY ${orderBy}
                 LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
                [...params, limit, (page - 1) * limit]
            ),
            db.query(
                `SELECT COUNT(*) AS total ${baseFrom}
                 WHERE u.is_active = true AND sp.portal_access_disabled = false
                   AND sp.show_on_public_site = true
                   AND u.role && $1::user_role_enum[] AND LOWER(sp.current_status) = 'available'`,
                [PUBLIC_ROLES]
            ),
        ]);

        const totalCount = parseInt(countRes.rows[0].total, 10);
        res.status(200).json({
            status: 'success',
            data: dataRes.rows,
            available_count: parseInt(availableRes.rows[0].total, 10),
            pagination: {
                current_page: page,
                per_page: limit,
                total_count: totalCount,
                total_pages: Math.ceil(totalCount / limit),
            },
        });
    } catch (error) {
        console.error('Get Public Staff Directory Error:', error);
        res.status(500).json({ status: 'error', message: 'Server error while fetching staff directory' });
    }
};

// Get top 5 staff members by highest average ratings
exports.getTopRatedStaff = async (req, res) => {
    try {
        const query = `
            SELECT 
                sp.staff_profile_id,
                sp.full_name,
                sp.designation,
                sp.qualifications,
                sp.document_urls,
                sp.home_address,
                sp.location,
                sp.gps_coordinates,
                sp.profile_picture_url,
                sp.current_status,
                sp.verification_status,
                sp.gender,
                sp.willing_to_live_in,
                sp.willing_to_stay_at_hospital,
                sp.can_dual_book,
                sp.date_of_birth,
                sp.experience_level,
                sp.doc_upload_token,
                sp.created_at,
                sp.advance_threshold_amount,
                CAST(sp.average_rating AS FLOAT) as average_rating,
                COALESCE(sp.total_reviews, 0) as total_reviews,
                u.user_id,
                u.role,
                u.is_active
            FROM staff_profiles sp
            JOIN users u ON sp.user_id = u.user_id
            WHERE u.is_active = true
              AND sp.portal_access_disabled = false
              AND sp.show_on_public_site = true
              AND u.role && ARRAY['CARETAKER','NURSE','NANNY','NURSING_ASSISTANT','PHYSIOTHERAPIST','COUNSELLOR']::user_role_enum[]
            ORDER BY COALESCE(sp.average_rating, 0) DESC, COALESCE(sp.total_reviews, 0) DESC, sp.created_at DESC
            LIMIT 24
        `;

        const result = await db.query(query);

        res.status(200).json({
            status: 'success',
            data: result.rows,
            count: result.rows.length
        });

    } catch (error) {
        console.error('Get Top Rated Staff Error:', error);
        res.status(500).json({
            status: 'error',
            message: 'Server error while fetching top rated staff members'
        });
    }
};

// Admin: Aggregate salary overview for all staff
exports.getStaffSalariesOverview = async (req, res) => {
    const showAll = req.query.all === 'true';
    // Optional period (Asia/Colombo days, inclusive). No dates = all time.
    const { from, to } = req.query;
    const isDay = (d) => /^\d{4}-\d{2}-\d{2}$/.test(String(d)) && !Number.isNaN(Date.parse(`${d}T00:00:00Z`));
    if ((from || to) && !(isDay(from) && isDay(to) && from <= to)) {
        return res.status(400).json({ status: 'error', message: 'Give both a start and an end date, start first' });
    }
    const allTime = !from && !to;
    try {
        const result = await db.query(`
            SELECT
                sp.staff_profile_id,
                sp.full_name,
                sp.staff_code,
                sp.gender,
                sp.designation,
                sp.current_status,
                COALESCE(sp.current_earnings, 0) AS current_earnings,
                u.mobile_number,
                COALESCE(earned.total_earned, 0) AS total_earned,
                COALESCE(paid.total_paid, 0) AS total_paid_out,
                last_pay.paid_at AS last_paid_at,
                sba.staff_bank_account_id,
                sba.bank_name,
                sba.account_number,
                sba.account_holder_name,
                sba.branch_name,
                sba.branch_code,
                COALESCE(e.days_worked, 0)::int AS days_worked,
                COALESCE(e.in_period, 0) AS in_period,
                COALESCE(e.after_period, 0) AS after_period,
                COALESCE(e.advances, 0) AS advances,
                COALESCE(e.deductions, 0) AS deductions,
                COALESCE(e.before_period, 0) AS before_period,
                COALESCE(pay.total_paid, 0) AS settled_total
            FROM staff_profiles sp
            JOIN users u ON sp.user_id = u.user_id
            LEFT JOIN (
                SELECT staff_profile_id, SUM(signed_amount) AS total_earned
                FROM staff_salary_ledger WHERE status::text = 'COMPLETED'
                GROUP BY staff_profile_id
            ) earned ON earned.staff_profile_id = sp.staff_profile_id
            LEFT JOIN (
                SELECT staff_profile_id, SUM(amount_paid) AS total_paid
                FROM staff_payments_tracking
                WHERE status IS DISTINCT FROM 'VOIDED'
                GROUP BY staff_profile_id
            ) paid ON paid.staff_profile_id = sp.staff_profile_id
            LEFT JOIN LATERAL (
                SELECT paid_at FROM staff_payments_tracking
                WHERE staff_profile_id = sp.staff_profile_id
                  AND status IS DISTINCT FROM 'VOIDED'
                ORDER BY paid_at DESC LIMIT 1
            ) last_pay ON true
            LEFT JOIN LATERAL (
                SELECT staff_bank_account_id, bank_name, account_number, account_holder_name, branch_name, branch_code
                FROM staff_bank_accounts
                WHERE staff_profile_id = sp.staff_profile_id AND is_active IS NOT FALSE
                ORDER BY created_at DESC LIMIT 1
            ) sba ON true
            ${PERIOD_FIGURES_JOIN}
            ${showAll ? '' : 'WHERE sp.current_earnings > 0'}
            ORDER BY sp.current_earnings DESC
        `, [from || null, to || null]);

        const staff = result.rows.map((r) => {
            const { in_period, after_period, advances, deductions, before_period, settled_total, branch_name, branch_code, ...rest } = r;
            const problems = buildLine(r, { amount: 0, remarks: '', senderMobile: '' }).problems;
            const bank_status = !r.account_number ? 'noacc' : problems.length ? 'nobr' : 'ok';
            return {
                ...rest,
                earned_in_period: Math.round(parseFloat(in_period) * 100) / 100,
                advances_in_period: Math.round(parseFloat(advances) * 100) / 100,
                deductions_in_period: Math.round(parseFloat(deductions) * 100) / 100,
                paid_in_period: paidForPeriod({ totalPaid: settled_total, earnedBefore: before_period, earnedInPeriod: in_period, allTime }),
                to_pay_in_period: periodAmount({ balance: r.current_earnings, earnedInPeriod: in_period, earnedAfter: after_period, allTime }),
                bank_status, // ok | nobr (account but a gap such as no branch code) | noacc
                bank_problems: problems,
                branch_code: branch_code || null,
            };
        });

        // Debts (negative balances) must not net off what is owed to other staff.
        const totalOutstanding = result.rows.reduce((sum, r) => sum + Math.max(0, parseFloat(r.current_earnings)), 0);

        res.status(200).json({
            status: 'success',
            data: {
                staff,
                total_outstanding: totalOutstanding,
                staff_count: result.rows.length
            }
        });
    } catch (error) {
        console.error('getStaffSalariesOverview Error:', error);
        res.status(500).json({ status: 'error', message: 'Server error while fetching salary overview' });
    }
};

// Admin: Per-booking salary breakdown for a single staff member
exports.getStaffBookingSalaryBreakdown = async (req, res) => {
    const { staff_profile_id } = req.params;
    try {
        const staffRes = await db.query(
            `SELECT sp.full_name, sp.designation, COALESCE(sp.current_earnings, 0) AS current_earnings
             FROM staff_profiles sp WHERE sp.staff_profile_id = $1`,
            [staff_profile_id]
        );
        if (!staffRes.rows.length) {
            return res.status(404).json({ status: 'error', message: 'Staff not found' });
        }

        const breakdownRes = { rows: await getSalaryBreakdown(db, staff_profile_id, { includeEmpty: true }) };

        const [payoutsRes, deductionsRes, advancesRes, bonusesRes] = await Promise.all([
            db.query(`
                SELECT
                    spt.staff_payment_id,
                    spt.amount_paid,
                    spt.payment_method,
                    spt.reference_number,
                    spt.notes,
                    spt.paid_at,
                    spt.status,
                    spt.salary_sheet_url,
                    ba.account_nickname AS company_account,
                    sba.bank_name AS staff_bank_name,
                    sba.account_number AS staff_account_number
                FROM staff_payments_tracking spt
                LEFT JOIN bank_accounts ba ON spt.company_bank_account_id = ba.account_id
                LEFT JOIN staff_bank_accounts sba ON spt.staff_bank_account_id = sba.staff_bank_account_id
                WHERE spt.staff_profile_id = $1
                  AND spt.status IS DISTINCT FROM 'VOIDED'
                ORDER BY spt.paid_at DESC
            `, [staff_profile_id]),
            db.query(`
                SELECT amount, notes AS reason, created_at
                FROM transactions
                WHERE staff_profile_id = $1 AND category = 'STAFF_DEDUCTION'
                ORDER BY created_at
            `, [staff_profile_id]),
            db.query(`
                SELECT amount, notes, created_at
                FROM transactions
                WHERE staff_profile_id = $1 AND category = 'STAFF_ADVANCE'
                ORDER BY created_at
            `, [staff_profile_id]),
            db.query(`
                SELECT amount, notes AS reason, created_at
                FROM transactions
                WHERE staff_profile_id = $1 AND category = 'STAFF_BONUS'
                ORDER BY created_at
            `, [staff_profile_id]),
        ]);

        const gross_total = breakdownRes.rows.reduce((s, r) => s + parseFloat(r.total_salary_earned || 0), 0);
        const total_deductions = deductionsRes.rows.reduce((s, r) => s + parseFloat(r.amount || 0), 0);
        const total_advances = advancesRes.rows.reduce((s, r) => s + parseFloat(r.amount || 0), 0);
        const total_paid_out = payoutsRes.rows.reduce((s, r) => s + parseFloat(r.amount_paid || 0), 0);
        const total_bonuses = bonusesRes.rows.reduce((s, r) => s + parseFloat(r.amount || 0), 0);
        const net_current_earnings = gross_total + total_bonuses - total_deductions - total_advances - total_paid_out;

        res.status(200).json({
            status: 'success',
            data: {
                staff: staffRes.rows[0],
                breakdown: breakdownRes.rows,
                bonuses: bonusesRes.rows,
                deductions: deductionsRes.rows,
                advances: advancesRes.rows,
                payouts: payoutsRes.rows,
                gross_total,
                total_bonuses,
                total_deductions,
                total_advances,
                total_paid_out,
                net_current_earnings,
            }
        });
    } catch (error) {
        console.error('getStaffBookingSalaryBreakdown Error:', error);
        res.status(500).json({ status: 'error', message: 'Server error while fetching salary breakdown' });
    }
};

// Admin: Monthly earnings breakdown for a staff member (used in individual Pay Modal preview)
exports.getStaffMonthlyEarnings = async (req, res) => {
    const { staff_profile_id } = req.params;
    const { year, month } = req.query;
    if (!year || !month) {
        return res.status(400).json({ status: 'error', message: 'year and month are required' });
    }
    try {
        const staffRes = await db.query(
            `SELECT sp.full_name, sp.designation, COALESCE(sp.current_earnings, 0) AS current_earnings
             FROM staff_profiles sp WHERE sp.staff_profile_id = $1`,
            [staff_profile_id]
        );
        if (!staffRes.rows.length) {
            return res.status(404).json({ status: 'error', message: 'Staff not found' });
        }

        const breakdownRes = { rows: await getSalaryBreakdown(db, staff_profile_id, { year: parseInt(year), month: parseInt(month) }) };

        const deductionsRes = await db.query(`
            SELECT amount, notes AS reason, created_at
            FROM transactions
            WHERE staff_profile_id = $1 AND category = 'STAFF_DEDUCTION'
              AND EXTRACT(YEAR FROM created_at) = $2 AND EXTRACT(MONTH FROM created_at) = $3
            ORDER BY created_at
        `, [staff_profile_id, parseInt(year), parseInt(month)]);

        const bonusesRes = await db.query(`
            SELECT amount, notes AS reason, created_at
            FROM transactions
            WHERE staff_profile_id = $1 AND category = 'STAFF_BONUS'
              AND EXTRACT(YEAR FROM created_at) = $2 AND EXTRACT(MONTH FROM created_at) = $3
            ORDER BY created_at
        `, [staff_profile_id, parseInt(year), parseInt(month)]);

        const advancesRes = await db.query(`
            SELECT amount, notes, created_at
            FROM transactions
            WHERE staff_profile_id = $1 AND category = 'STAFF_ADVANCE'
              AND EXTRACT(YEAR FROM created_at) = $2 AND EXTRACT(MONTH FROM created_at) = $3
            ORDER BY created_at
        `, [staff_profile_id, parseInt(year), parseInt(month)]);

        const payoutsRes = await db.query(`
            SELECT amount_paid, paid_at, payment_method, reference_number
            FROM staff_payments_tracking
            WHERE staff_profile_id = $1
              AND status IS DISTINCT FROM 'VOIDED'
              AND COALESCE(salary_month, date_trunc('month', paid_at)::date) = make_date($2::int, $3::int, 1)
            ORDER BY paid_at
        `, [staff_profile_id, parseInt(year), parseInt(month)]);

        // Transactions and payouts strictly before the selected month — to compute carried-over outstanding
        const [preSalary, preTxnRes, prePayoutsRes] = await Promise.all([
            getSalaryEarnedBefore(db, staff_profile_id, parseInt(year), parseInt(month)),
            db.query(`
                SELECT
                    COALESCE(SUM(CASE WHEN category = 'STAFF_BONUS'     THEN amount ELSE 0 END), 0) AS pre_bonuses,
                    COALESCE(SUM(CASE WHEN category = 'STAFF_DEDUCTION' THEN amount ELSE 0 END), 0) AS pre_deductions,
                    COALESCE(SUM(CASE WHEN category = 'STAFF_ADVANCE'   THEN amount ELSE 0 END), 0) AS pre_advances
                FROM transactions
                WHERE staff_profile_id = $1
                  AND category IN ('STAFF_BONUS', 'STAFF_DEDUCTION', 'STAFF_ADVANCE')
                  AND COALESCE(salary_month, date_trunc('month', created_at)::date) < make_date($2::int, $3::int, 1)
            `, [staff_profile_id, parseInt(year), parseInt(month)]),
            db.query(`
                SELECT COALESCE(SUM(amount_paid), 0) AS pre_payouts
                FROM staff_payments_tracking
                WHERE staff_profile_id = $1
                  AND status IS DISTINCT FROM 'VOIDED'
                  AND COALESCE(salary_month, date_trunc('month', paid_at)::date) < make_date($2::int, $3::int, 1)
            `, [staff_profile_id, parseInt(year), parseInt(month)]),
        ]);

        const gross_total = breakdownRes.rows.reduce((s, r) => s + parseFloat(r.total_salary_earned || 0), 0);
        const total_deductions = deductionsRes.rows.reduce((s, r) => s + parseFloat(r.amount || 0), 0);
        const total_advances = advancesRes.rows.reduce((s, r) => s + parseFloat(r.amount || 0), 0);
        const total_payouts = payoutsRes.rows.reduce((s, r) => s + parseFloat(r.amount_paid || 0), 0);
        const total_bonuses = bonusesRes.rows.reduce((s, r) => s + parseFloat(r.amount || 0), 0);
        const month_net = gross_total + total_bonuses - total_deductions - total_advances - total_payouts;

        const pre = preTxnRes.rows[0];
        const previous_leftover = Math.round((parseFloat(preSalary) + parseFloat(pre.pre_bonuses) - parseFloat(pre.pre_deductions) - parseFloat(pre.pre_advances) - parseFloat(prePayoutsRes.rows[0].pre_payouts)) * 100) / 100;

        const month_total = month_net + previous_leftover;

        res.status(200).json({
            status: 'success',
            data: {
                staff: staffRes.rows[0],
                breakdown: breakdownRes.rows,
                bonuses: bonusesRes.rows,
                deductions: deductionsRes.rows,
                advances: advancesRes.rows,
                payouts: payoutsRes.rows,
                gross_total,
                total_bonuses,
                total_deductions,
                total_advances,
                total_payouts,
                month_net,
                previous_leftover,
                month_total,
            }
        });
    } catch (error) {
        console.error('getStaffMonthlyEarnings Error:', error);
        res.status(500).json({ status: 'error', message: 'Server error' });
    }
};

// Admin: Ledger of all generated salary sheet PDFs
exports.getSalarySheetLedger = async (req, res) => {
    try {
        const result = await db.query(`
            SELECT
                spt.staff_payment_id,
                spt.staff_profile_id,
                spt.amount_paid,
                spt.payment_method,
                spt.reference_number,
                spt.notes,
                spt.paid_at,
                spt.status,
                spt.salary_sheet_url,
                spt.notification_sent_at,
                spt.voided_at,
                spt.voided_by_name,
                spt.void_reason,
                to_char(spt.salary_month, 'YYYY-MM') AS salary_month,
                sp.full_name AS staff_name,
                sp.designation,
                ba.account_nickname AS company_account,
                sba.bank_name AS staff_bank_name
            FROM staff_payments_tracking spt
            JOIN staff_profiles sp ON spt.staff_profile_id = sp.staff_profile_id
            LEFT JOIN bank_accounts ba ON spt.company_bank_account_id = ba.account_id
            LEFT JOIN staff_bank_accounts sba ON spt.staff_bank_account_id = sba.staff_bank_account_id
            WHERE spt.salary_sheet_url IS NOT NULL
            ORDER BY spt.paid_at DESC
        `);
        res.status(200).json({ status: 'success', data: result.rows });
    } catch (error) {
        console.error('getSalarySheetLedger Error:', error);
        res.status(500).json({ status: 'error', message: 'Server error' });
    }
};

// Admin: Bulk payout for multiple staff members
exports.bulkStaffPayouts = async (req, res) => {
    const { payouts, company_bank_account_id, payment_method, reference_number, notes, payment_date } = req.body;

    if (!Array.isArray(payouts) || payouts.length === 0) {
        return res.status(400).json({ status: 'error', message: 'payouts array is required' });
    }

    const parsedDate = parsePaymentDate(payment_date);
    if (parsedDate.error) {
        return res.status(400).json({ status: 'error', message: parsedDate.error });
    }
    const ledgerTimestamp = parsedDate.ledgerTimestamp;

    let salaryMonth;
    try { salaryMonth = toDbMonth(req.body.salary_month); }
    catch (e) { return res.status(400).json({ status: 'error', message: e.message }); }

    const bulkPaymentMethod = payment_method || 'BANK_TRANSFER';
    if (!_VALID_PAYOUT_METHODS.includes(bulkPaymentMethod)) {
        return res.status(400).json({ status: 'error', message: `payment_method must be one of: ${_VALID_PAYOUT_METHODS.join(', ')}` });
    }
    if (bulkPaymentMethod === 'BANK_TRANSFER' && !company_bank_account_id) {
        return res.status(400).json({ status: 'error', message: 'company_bank_account_id is required for BANK_TRANSFER' });
    }

    // A CASH payout is physical cash paid out of the till — route it to Petty Cash.
    const resolvedCompanyBankAccountId = await resolveBankAccountId(bulkPaymentMethod, company_bank_account_id);

    const results = [];

    for (const item of payouts) {
        const { staff_profile_id, amount, staff_bank_account_id } = item;

        if (!staff_profile_id || !amount || isNaN(amount) || Number(amount) <= 0) {
            results.push({ staff_profile_id, status: 'error', message: 'Invalid staff_profile_id or amount' });
            continue;
        }

        const client = await db.pool.connect();
        try {
            await client.query('BEGIN');

            const sel = await client.query(
                `SELECT current_earnings FROM staff_profiles WHERE staff_profile_id = $1 FOR UPDATE`,
                [staff_profile_id]
            );

            if (!sel.rows.length) {
                await client.query('ROLLBACK');
                results.push({ staff_profile_id, status: 'error', message: 'Staff not found' });
                continue;
            }

            const currentEarnings = parseFloat(sel.rows[0].current_earnings || 0);
            const payoutAmount = parseFloat(amount);

            if (payoutAmount > currentEarnings) {
                await client.query('ROLLBACK');
                results.push({ staff_profile_id, status: 'error', message: 'Insufficient balance' });
                continue;
            }

            const newEarnings = (currentEarnings - payoutAmount).toFixed(2);
            await client.query(
                `UPDATE staff_profiles SET current_earnings = $1 WHERE staff_profile_id = $2`,
                [newEarnings, staff_profile_id]
            );

            await client.query(
                `UPDATE staff_wallet SET balance = CASE WHEN balance < 0 THEN balance - $1 ELSE GREATEST(balance - $1, 0) END, updated_at = NOW() WHERE staff_profile_id = $2`,
                [payoutAmount, staff_profile_id]
            );

            const insertTrans = await client.query(
                `INSERT INTO transactions (staff_profile_id, category, amount, transaction_type, bank_account_id, payment_method, reference_number, verified_by, status, created_at)
                 VALUES ($1, 'STAFF_SALARY_PAID', $2, 'DEBIT', $3, $4, $5, $6, 'COMPLETED', COALESCE($7::timestamptz, NOW()))
                 RETURNING transaction_id`,
                [staff_profile_id, payoutAmount, resolvedCompanyBankAccountId, bulkPaymentMethod, reference_number || null, req.user.user_id, ledgerTimestamp]
            );

            const transaction_id = insertTrans.rows[0].transaction_id;

            const insertBulkPayment = await client.query(
                `INSERT INTO staff_payments_tracking (staff_profile_id, company_bank_account_id, staff_bank_account_id, transaction_id, amount_paid, payment_method, reference_number, notes, paid_by, paid_at, status, created_at, salary_month)
                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, COALESCE($10::timestamptz, NOW()), 'COMPLETED', NOW(), $11::date)
                 RETURNING staff_payment_id`,
                [staff_profile_id, resolvedCompanyBankAccountId, bulkPaymentMethod === 'CASH' ? null : staff_bank_account_id || null, transaction_id, payoutAmount, bulkPaymentMethod, reference_number || null, notes || null, req.user.user_id, ledgerTimestamp, salaryMonth]
            );
            const bulkStaffPaymentId = insertBulkPayment.rows[0].staff_payment_id;
            await payoutDays.settleDaysOldestFirst(client, staff_profile_id, payoutAmount, bulkStaffPaymentId);

            await client.query('COMMIT');

            try {
                const actorNameRes = await db.query('SELECT full_name FROM staff_profiles WHERE user_id = $1', [req.user.user_id]);
                const actorName = actorNameRes.rows[0]?.full_name || 'Admin';
                const actorRole = Array.isArray(req.user?.role) ? req.user.role[0] : req.user?.role;
                await logActivity({
                    actorUserId: req.user.user_id,
                    actorName,
                    actorRole: typeof actorRole === 'string' ? actorRole.replace(/\{|\}/g, '').split(',')[0].trim() : String(actorRole),
                    actionType: 'STAFF_PAYOUT_CREATED',
                    entityType: 'STAFF_PAYOUT',
                    entityId: String(transaction_id),
                    details: { staff_profile_id, amount: payoutAmount, payment_method: bulkPaymentMethod, bulk: true },
                });
            } catch (logErr) {
                console.error('Activity log failed (bulkStaffPayouts):', logErr.message);
            }

            // The sheet covers the month the payout is dated in (a backdated payout
            // shows that month's figures, not the current month's).
            const _sheetDay = _colomboDay(ledgerTimestamp || new Date());
            const _bulkMonthYear = { year: _sheetDay.year, month: _sheetDay.month };
            _sendSalaryPayoutNotifications(staff_profile_id, payoutAmount, payment_method || 'BANK_TRANSFER', reference_number, notes, bulkStaffPaymentId, _bulkMonthYear, true, ledgerTimestamp)
                .catch(err => console.error('[Salary Notification] bulkStaffPayouts:', err.message));

            results.push({ staff_profile_id, status: 'success', transaction_id });
        } catch (error) {
            console.error('bulkStaffPayouts item error:', error);
            try { await client.query('ROLLBACK'); } catch (e) { /* ignore */ }
            results.push({ staff_profile_id, status: 'error', message: 'Server error' });
        } finally {
            client.release();
        }
    }

    const allOk = results.every(r => r.status === 'success');
    const anyOk = results.some(r => r.status === 'success');
    return res.status(200).json({
        status: allOk ? 'success' : anyOk ? 'partial' : 'error',
        message: allOk ? 'All payouts processed' : anyOk ? 'Some payouts failed' : 'All payouts failed',
        results
    });
};

// Admin: Resend WhatsApp + SMS for a single salary sheet payout
exports.resendSalarySheetNotification = async (req, res) => {
    const { staff_payment_id } = req.params;
    try {
        await _sendNotificationForPayoutId(staff_payment_id);
        res.status(200).json({ status: 'success', message: 'Notification sent successfully' });

        // Activity log — non-fatal, fire after response
        try {
            const payoutRes = await db.query(`
                SELECT spt.amount_paid, spt.payment_method, spt.paid_at, sp.full_name AS staff_name
                FROM staff_payments_tracking spt
                JOIN staff_profiles sp ON spt.staff_profile_id = sp.staff_profile_id
                WHERE spt.staff_payment_id = $1
            `, [staff_payment_id]);
            const p = payoutRes.rows[0];
            const monthLabel = p ? new Date(p.paid_at).toLocaleDateString('en-GB', { month: 'long', year: 'numeric' }) : '';
            const actorRole = Array.isArray(req.user.role) ? req.user.role[0] : req.user.role;
            const actorNameRes = await db.query('SELECT full_name FROM staff_profiles WHERE user_id = $1', [req.user.user_id]);
            const actorName = actorNameRes.rows[0]?.full_name || 'Admin';
            await logActivity({
                actorUserId: req.user.user_id,
                actorName,
                actorRole: typeof actorRole === 'string' ? actorRole.replace(/\{|\}/g, '').split(',')[0].trim() : String(actorRole),
                actionType: 'SALARY_SHEET_NOTIFICATION_SENT',
                entityType: 'SALARY_SHEET',
                entityId: String(staff_payment_id),
                details: {
                    mode: 'individual',
                    staff_name: p?.staff_name,
                    month: monthLabel,
                    amount_paid: p?.amount_paid,
                    payment_method: p?.payment_method,
                },
            });
        } catch (logErr) {
            console.error('Activity log failed (resendSalarySheetNotification):', logErr.message);
        }
    } catch (error) {
        console.error('resendSalarySheetNotification Error:', error);
        res.status(error.message === 'Payout record not found' ? 404 : 500)
           .json({ status: 'error', message: error.message || 'Server error' });
    }
};

// Admin: Bulk resend WhatsApp + SMS for multiple salary sheet payouts
exports.bulkResendSalarySheetNotifications = async (req, res) => {
    const { staff_payment_ids, mode = 'selective' } = req.body;

    if (!Array.isArray(staff_payment_ids) || staff_payment_ids.length === 0) {
        return res.status(400).json({ status: 'error', message: 'staff_payment_ids array is required' });
    }

    const results = [];
    for (const id of staff_payment_ids) {
        try {
            await _sendNotificationForPayoutId(id);
            results.push({ staff_payment_id: id, status: 'success' });
        } catch (err) {
            console.error(`bulkResendSalarySheetNotifications: error for ${id}:`, err.message);
            results.push({ staff_payment_id: id, status: 'error', message: err.message });
        }
    }

    const successCount = results.filter(r => r.status === 'success').length;
    const failCount = results.length - successCount;
    res.status(200).json({ status: 'success', results, successCount, total: staff_payment_ids.length });

    // Activity log — non-fatal, fire after response
    // mode: 'selective' = user picked specific checkboxes, 'all' = send all in view, 'unsent' = send unsent only
    if (successCount > 0) {
        try {
            const actionType = mode === 'selective'
                ? 'SALARY_SHEET_NOTIFICATIONS_SENT_SELECTIVE'
                : 'SALARY_SHEET_NOTIFICATIONS_SENT_BULK';
            const actorRole = Array.isArray(req.user.role) ? req.user.role[0] : req.user.role;
            const actorNameRes = await db.query('SELECT full_name FROM staff_profiles WHERE user_id = $1', [req.user.user_id]);
            const actorName = actorNameRes.rows[0]?.full_name || 'Admin';

            const successIds = results.filter(r => r.status === 'success').map(r => r.staff_payment_id);

            // For selective sends, look up the specific sheets that were sent
            let sent_sheets = undefined;
            if (mode === 'selective' && successIds.length > 0) {
                const sheetsRes = await db.query(`
                    SELECT spt.staff_payment_id, spt.amount_paid, spt.payment_method, spt.reference_number, spt.paid_at,
                           sp.full_name AS staff_name, sp.designation
                    FROM staff_payments_tracking spt
                    JOIN staff_profiles sp ON spt.staff_profile_id = sp.staff_profile_id
                    WHERE spt.staff_payment_id = ANY($1::uuid[])
                    ORDER BY sp.full_name
                `, [successIds]);
                sent_sheets = sheetsRes.rows.map(r => ({
                    staff_payment_id: r.staff_payment_id,
                    staff_name: r.staff_name,
                    designation: r.designation,
                    month: new Date(r.paid_at).toLocaleDateString('en-GB', { month: 'long', year: 'numeric' }),
                    amount_paid: r.amount_paid,
                    payment_method: r.payment_method,
                    reference_number: r.reference_number || null,
                }));
            }

            await logActivity({
                actorUserId: req.user.user_id,
                actorName,
                actorRole: typeof actorRole === 'string' ? actorRole.replace(/\{|\}/g, '').split(',')[0].trim() : String(actorRole),
                actionType,
                entityType: 'SALARY_SHEET',
                entityId: null,
                details: {
                    mode,
                    success_count: successCount,
                    fail_count: failCount,
                    total: staff_payment_ids.length,
                    ...(sent_sheets !== undefined && { sent_sheets }),
                    failed_ids: results.filter(r => r.status === 'error').map(r => r.staff_payment_id),
                },
            });
        } catch (logErr) {
            console.error('Activity log failed (bulkResendSalarySheetNotifications):', logErr.message);
        }
    }
};

// Admin: Full export data for Excel download (all staff, all transactions)
exports.getStaffSalariesExportData = async (req, res) => {
    try {
        const [overviewRes, salaryRes, payoutRes] = await Promise.all([
            db.query(`
                SELECT
                    sp.staff_profile_id,
                    sp.full_name,
                    sp.designation,
                    sp.current_status,
                    COALESCE(sp.current_earnings, 0) AS current_earnings,
                    u.mobile_number,
                    COALESCE(earned.total_earned, 0) AS total_earned,
                    COALESCE(paid.total_paid, 0) AS total_paid_out,
                    last_pay.paid_at AS last_paid_at,
                    sba.bank_name,
                    sba.account_number
                FROM staff_profiles sp
                JOIN users u ON sp.user_id = u.user_id
                LEFT JOIN (
                    SELECT staff_profile_id, SUM(signed_amount) AS total_earned
                FROM staff_salary_ledger WHERE status::text = 'COMPLETED'
                GROUP BY staff_profile_id
                ) earned ON earned.staff_profile_id = sp.staff_profile_id
                LEFT JOIN (
                    SELECT staff_profile_id, SUM(amount_paid) AS total_paid
                    FROM staff_payments_tracking
                    WHERE status IS DISTINCT FROM 'VOIDED'
                    GROUP BY staff_profile_id
                ) paid ON paid.staff_profile_id = sp.staff_profile_id
                LEFT JOIN LATERAL (
                    SELECT paid_at FROM staff_payments_tracking
                    WHERE staff_profile_id = sp.staff_profile_id
                      AND status IS DISTINCT FROM 'VOIDED'
                    ORDER BY paid_at DESC LIMIT 1
                ) last_pay ON true
                LEFT JOIN LATERAL (
                    SELECT bank_name, account_number
                    FROM staff_bank_accounts
                    WHERE staff_profile_id = sp.staff_profile_id
                    ORDER BY created_at ASC LIMIT 1
                ) sba ON true
                ORDER BY sp.full_name ASC
            `),
            db.query(`
                SELECT
                    sp.staff_profile_id,
                    sp.full_name,
                    sp.designation,
                    b.booking_code,
                    NULLIF(CONCAT_WS(' ', NULLIF(pp.honorific, ''), pp.full_name), '') AS patient_name,
                    bsa.daily_rate,
                    bsa.service_start_date,
                    bsa.service_end_date,
                    t.created_at AS earned_date,
                    to_char(${WORK_DAY_SQL}, 'YYYY-MM-DD') AS work_date,
                    -- Reversals (DEBIT) come out negative so totals net off, as on the page.
                    CASE WHEN t.transaction_type = 'DEBIT' THEN -t.amount ELSE t.amount END AS earned_amount
                FROM transactions t
                JOIN staff_profiles sp ON t.staff_profile_id = sp.staff_profile_id
                ${WORK_DAY_JOIN}
                LEFT JOIN bookings b ON t.booking_id = b.booking_id
                -- One assignment per ledger row (a staff member can have several on a booking, which
                -- used to repeat the row): the one covering the day worked, else the latest.
                LEFT JOIN LATERAL (
                    SELECT a.daily_rate, a.service_start_date, a.service_end_date
                    FROM booking_staff_assignments a
                    WHERE a.booking_id = t.booking_id AND a.staff_profile_id = t.staff_profile_id
                    ORDER BY ((${WORK_DAY_SQL}) >= a.service_start_date::date
                              AND (a.service_end_date IS NULL OR (${WORK_DAY_SQL}) <= a.service_end_date::date)) DESC NULLS LAST,
                             a.service_start_date DESC NULLS LAST
                    LIMIT 1
                ) bsa ON true
                LEFT JOIN patient_profiles pp ON b.patient_id = pp.patient_id
                WHERE t.category = 'STAFF_SALARY' AND t.status = 'COMPLETED'
                ORDER BY t.created_at DESC
            `),
            db.query(`
                SELECT
                    sp.staff_profile_id,
                    sp.full_name,
                    spt.amount_paid,
                    spt.payment_method,
                    spt.reference_number,
                    spt.notes,
                    spt.paid_at,
                    spt.status,
                    ba.account_nickname AS company_account,
                    sba.bank_name AS staff_bank_name,
                    sba.account_number AS staff_account_number
                FROM staff_payments_tracking spt
                JOIN staff_profiles sp ON spt.staff_profile_id = sp.staff_profile_id
                LEFT JOIN bank_accounts ba ON spt.company_bank_account_id = ba.account_id
                LEFT JOIN staff_bank_accounts sba ON spt.staff_bank_account_id = sba.staff_bank_account_id
                ORDER BY spt.paid_at DESC
            `)
        ]);

        try {
            const actorNameRes = await db.query('SELECT full_name FROM staff_profiles WHERE user_id = $1', [req.user.user_id]);
            const actorName = actorNameRes.rows[0]?.full_name || 'Admin';
            const actorRole = Array.isArray(req.user?.role) ? req.user.role[0] : req.user?.role;
            await logActivity({
                actorUserId: req.user.user_id,
                actorName,
                actorRole: typeof actorRole === 'string' ? actorRole.replace(/\{|\}/g, '').split(',')[0].trim() : String(actorRole),
                actionType: 'SALARY_EXPORT_DOWNLOADED',
                entityType: 'SALARY_REPORT',
                entityId: 'all',
                details: {
                    staff_count: overviewRes.rows.length,
                    salary_transaction_count: salaryRes.rows.length,
                    payout_count: payoutRes.rows.length,
                },
            });
        } catch (logErr) {
            console.error('Activity log failed (getStaffSalariesExportData):', logErr.message);
        }

        res.status(200).json({
            status: 'success',
            data: {
                staff_overview: overviewRes.rows,
                salary_transactions: salaryRes.rows,
                payout_transactions: payoutRes.rows
            }
        });
    } catch (error) {
        console.error('getStaffSalariesExportData Error:', error);
        res.status(500).json({ status: 'error', message: 'Server error while fetching export data' });
    }
};

