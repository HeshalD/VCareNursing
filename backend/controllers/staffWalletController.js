// backend/controllers/staffWalletController.js

const bcrypt = require('bcrypt');
const { pool } = require('../config/db');
const { logActivity } = require('../utils/activityLogger');
const { toDbMonth, toDbMonthOr } = require('../services/salaryMonth');
const { parsePaymentDate } = require('../utils/paymentDate');
const { resolveBankAccountId } = require('../utils/pettyCash');
const { sendStaffAdvanceRequestSent, sendStaffAdvanceApproved, sendStaffAdvanceRejected } = require('../utils/metaWhatsapp');
const { sendStaffAdvanceApprovedSms, sendStaffAdvanceRejectedSms } = require('../utils/sms');

async function getReviewerName(userId) {
  const result = await pool.query(
    'SELECT full_name FROM staff_profiles WHERE user_id = $1',
    [userId]
  );
  return result.rows[0]?.full_name || 'Admin';
}

function extractActorRole(role) {
  const raw = Array.isArray(role) ? role[0] : role;
  return typeof raw === 'string' ? raw.replace(/\{|\}/g, '').trim() : String(raw);
}

// GET /api/staff-wallet/my-wallet
// Staff views their own wallet balance
const getMyWallet = async (req, res) => {
  try {
    const staff = await pool.query(
      `SELECT sp.staff_profile_id, sp.full_name, sp.advance_threshold_amount, 
              COALESCE(sw.balance, 0) AS balance
       FROM staff_profiles sp
       LEFT JOIN staff_wallet sw ON sw.staff_profile_id = sp.staff_profile_id
       WHERE sp.user_id = $1`,
      [req.user.user_id]
    );

    if (!staff.rows.length) {
      return res.status(404).json({ status: 'error', message: 'Staff profile not found' });
    }

    res.json({ status: 'success', data: staff.rows[0] });
  } catch (err) {
    console.error('getMyWallet error:', err);
    res.status(500).json({ status: 'error', message: 'Server error' });
  }
};

// GET /api/staff-wallet/my-advances
// Staff views their own advance request history
const getMyAdvances = async (req, res) => {
  try {
    const staffResult = await pool.query(
      `SELECT staff_profile_id
       FROM staff_profiles
       WHERE user_id = $1`,
      [req.user.user_id]
    );

    if (!staffResult.rows.length) {
      return res.status(404).json({ status: 'error', message: 'Staff profile not found' });
    }

    const { staff_profile_id } = staffResult.rows[0];

    const advancesResult = await pool.query(
      `SELECT advance_id, advance_code, staff_profile_id, amount_requested, status, requested_at, approved_at,
              rejected_reason, reviewed_by_user_id, reviewed_by_name
       FROM staff_advances
       WHERE staff_profile_id = $1
       ORDER BY requested_at DESC`,
      [staff_profile_id]
    );

    return res.json({ status: 'success', data: advancesResult.rows });
  } catch (err) {
    console.error('getMyAdvances error:', err);
    return res.status(500).json({ status: 'error', message: 'Server error' });
  }
};

// POST /api/staff-wallet/request-advance
// Staff requests an advance
const requestAdvance = async (req, res) => {
  const { amount_requested } = req.body;

  if (!amount_requested || amount_requested <= 0) {
    return res.status(400).json({ status: 'error', message: 'Invalid amount' });
  }

  try {
    // Get staff profile + wallet balance + threshold
    const result = await pool.query(
      `SELECT sp.staff_profile_id, sp.full_name, u.mobile_number, sp.advance_threshold_amount,
              COALESCE(sw.balance, 0) AS balance
       FROM staff_profiles sp
       JOIN users u ON u.user_id = sp.user_id
       LEFT JOIN staff_wallet sw ON sw.staff_profile_id = sp.staff_profile_id
       WHERE sp.user_id = $1`,
      [req.user.user_id]
    );

    if (!result.rows.length) {
      return res.status(404).json({ status: 'error', message: 'Staff profile not found' });
    }

    const { staff_profile_id, full_name, mobile_number, advance_threshold_amount, balance } = result.rows[0];

    // Threshold check
    if (parseFloat(balance) < parseFloat(advance_threshold_amount)) {
      return res.status(403).json({
        status: 'error',
        message: `You need a minimum accrued balance of Rs. ${advance_threshold_amount} to request an advance. Your current balance is Rs. ${balance}.`
      });
    }

    // Check no pending advance already exists
    const existing = await pool.query(
      `SELECT advance_id FROM staff_advances 
       WHERE staff_profile_id = $1 AND status = 'PENDING'`,
      [staff_profile_id]
    );

    if (existing.rows.length) {
      return res.status(400).json({
        status: 'error',
        message: 'You already have a pending advance request.'
      });
    }

    // Create the advance request
    const advance = await pool.query(
      `INSERT INTO staff_advances (staff_profile_id, amount_requested, status, requested_at)
       VALUES ($1, $2, 'PENDING', NOW())
       RETURNING *`,
      [staff_profile_id, amount_requested]
    );

    if (mobile_number) {
      sendStaffAdvanceRequestSent(mobile_number, full_name, amount_requested).catch((err) =>
        console.error('[WA] sendStaffAdvanceRequestSent failed:', err.message)
      );
    }

    res.status(201).json({ status: 'success', data: advance.rows[0] });
  } catch (err) {
    console.error('requestAdvance error:', err);
    res.status(500).json({ status: 'error', message: 'Server error' });
  }
};

// POST /api/staff-wallet/approve-advance/:advanceId
// Admin approves an advance — debits the wallet
// How an advance is paid. The account is stamped on the money-out ledger row, which is what takes
// the amount off that account's balance. Cash comes out of petty cash.
async function advancePayment(body) {
  const fail = (message) => Object.assign(new Error(message), { httpStatus: 400 });
  const method = body?.payment_method;
  if (!['BANK_TRANSFER', 'CHEQUE', 'CASH'].includes(method)) throw fail('Choose how the advance is paid.');
  const chosen = method === 'CASH' ? null : body.company_bank_account_id || null;
  if (method === 'BANK_TRANSFER' && !chosen) throw fail('Choose the company account the advance is paid from.');
  if (chosen) {
    const acc = await pool.query('SELECT 1 FROM bank_accounts WHERE account_id = $1 AND is_active IS NOT FALSE', [chosen]);
    if (!acc.rows.length) throw fail('Company account not found.');
  }
  return { method, accountId: await resolveBankAccountId(method, chosen) };
}

const approveAdvance = async (req, res) => {
  const { advanceId } = req.params;
  let payment;
  try { payment = await advancePayment(req.body); }
  catch (e) { return res.status(e.httpStatus || 500).json({ status: 'error', message: e.message }); }
  const client = await pool.connect();

  try {
    const reviewerName = await getReviewerName(req.user.user_id);

    await client.query('BEGIN');

    // Get the advance
    const advanceResult = await client.query(
      `SELECT * FROM staff_advances WHERE advance_id = $1 AND status = 'PENDING'`,
      [advanceId]
    );

    if (!advanceResult.rows.length) {
      await client.query('ROLLBACK');
      return res.status(404).json({ status: 'error', message: 'Pending advance not found' });
    }

    const advance = advanceResult.rows[0];

    // Check wallet has enough balance
    const walletResult = await client.query(
      `SELECT * FROM staff_wallet WHERE staff_profile_id = $1`,
      [advance.staff_profile_id]
    );

    if (!walletResult.rows.length || parseFloat(walletResult.rows[0].balance) < parseFloat(advance.amount_requested)) {
      await client.query('ROLLBACK');
      return res.status(400).json({ status: 'error', message: 'Insufficient wallet balance to approve this advance' });
    }

    // Debit the wallet (controls advance eligibility)
    await client.query(
      `UPDATE staff_wallet
       SET balance = balance - $1, updated_at = NOW()
       WHERE staff_profile_id = $2`,
      [advance.amount_requested, advance.staff_profile_id]
    );

    // Also reduce current_earnings (controls how much can be paid out) so the
    // advance lowers the payout ceiling — an advance is an early payout of earnings.
    // Without this the staff member could be over-paid (advance + full payout).
    await client.query(
      `UPDATE staff_profiles
       SET current_earnings = CASE WHEN COALESCE(current_earnings, 0) < 0 THEN current_earnings - $1
                                    ELSE GREATEST(COALESCE(current_earnings, 0) - $1, 0) END
       WHERE staff_profile_id = $2`,
      [advance.amount_requested, advance.staff_profile_id]
    );

    // Log the wallet movement (staff wallet history)
    await client.query(
      `INSERT INTO staff_wallet_transactions
        (staff_profile_id, type, amount, reason, reference_id, created_at)
       VALUES ($1, 'DEBIT', $2, 'ADVANCE_DEDUCTION', $3, NOW())`,
      [advance.staff_profile_id, advance.amount_requested, advance.advance_id]
    );

    // Record the same advance in the main transactions ledger as money out
    await client.query(
      `INSERT INTO transactions
        (staff_profile_id, category, transaction_type, amount, status, notes,
         reference_number, created_by, verified_by, created_at, payment_method, bank_account_id)
       VALUES ($1, 'STAFF_ADVANCE', 'DEBIT', $2, 'COMPLETED', $3, $4, $5, $5, NOW(), $6, $7)`,
      [
        advance.staff_profile_id,
        advance.amount_requested,
        `Salary advance approved by ${reviewerName}`,
        advance.advance_id,
        req.user.user_id,
        payment.method,
        payment.accountId,
      ]
    );

    // Update advance status and record reviewer
    const updated = await client.query(
      `UPDATE staff_advances
       SET status = 'APPROVED', approved_at = NOW(),
           reviewed_by_user_id = $1, reviewed_by_name = $2
       WHERE advance_id = $3
       RETURNING *`,
      [req.user.user_id, reviewerName, advanceId]
    );

    await client.query('COMMIT');

    await logActivity({
      actorUserId: req.user.user_id,
      actorName: reviewerName,
      actorRole: extractActorRole(req.user.role),
      actionType: 'ADVANCE_APPROVED',
      entityType: 'STAFF_ADVANCE',
      entityId: advanceId,
      details: { staff_profile_id: advance.staff_profile_id, amount: advance.amount_requested }
    });

    // Notify staff via WhatsApp + SMS (non-blocking)
    const staffContactRes = await pool.query(
      `SELECT sp.full_name, u.mobile_number
       FROM staff_profiles sp
       JOIN users u ON u.user_id = sp.user_id
       WHERE sp.staff_profile_id = $1`,
      [advance.staff_profile_id]
    );
    if (staffContactRes.rows.length && staffContactRes.rows[0].mobile_number) {
      const { full_name, mobile_number } = staffContactRes.rows[0];
      const newBalance = (parseFloat(walletResult.rows[0].balance) - parseFloat(advance.amount_requested)).toFixed(2);
      sendStaffAdvanceApproved(mobile_number, full_name, advance.amount_requested, newBalance)
        .catch((err) => console.error('[WA] sendStaffAdvanceApproved failed:', err.message));
      sendStaffAdvanceApprovedSms(mobile_number, full_name, advance.amount_requested, newBalance)
        .catch((err) => console.error('[SMS] sendStaffAdvanceApprovedSms failed:', err.message));
    }

    res.json({ status: 'success', data: updated.rows[0] });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('approveAdvance error:', err);
    res.status(500).json({ status: 'error', message: 'Server error' });
  } finally {
    client.release();
  }
};

// POST /api/staff-wallet/reject-advance/:advanceId
// Admin rejects an advance
const rejectAdvance = async (req, res) => {
  const { advanceId } = req.params;
  const { reason } = req.body;

  try {
    const reviewerName = await getReviewerName(req.user.user_id);

    const result = await pool.query(
      `UPDATE staff_advances
       SET status = 'REJECTED', rejected_reason = $1,
           reviewed_by_user_id = $2, reviewed_by_name = $3
       WHERE advance_id = $4 AND status = 'PENDING'
       RETURNING *`,
      [reason || null, req.user.user_id, reviewerName, advanceId]
    );

    if (!result.rows.length) {
      return res.status(404).json({ status: 'error', message: 'Pending advance not found' });
    }

    await logActivity({
      actorUserId: req.user.user_id,
      actorName: reviewerName,
      actorRole: extractActorRole(req.user.role),
      actionType: 'ADVANCE_REJECTED',
      entityType: 'STAFF_ADVANCE',
      entityId: advanceId,
      details: {
        staff_profile_id: result.rows[0].staff_profile_id,
        amount: result.rows[0].amount_requested,
        reason: reason || null
      }
    });

    // Notify staff via WhatsApp + SMS (non-blocking)
    const staffContactRes = await pool.query(
      `SELECT sp.full_name, u.mobile_number
       FROM staff_profiles sp
       JOIN users u ON u.user_id = sp.user_id
       WHERE sp.staff_profile_id = $1`,
      [result.rows[0].staff_profile_id]
    );
    if (staffContactRes.rows.length && staffContactRes.rows[0].mobile_number) {
      const { full_name, mobile_number } = staffContactRes.rows[0];
      sendStaffAdvanceRejected(mobile_number, full_name, result.rows[0].amount_requested, reason)
        .catch((err) => console.error('[WA] sendStaffAdvanceRejected failed:', err.message));
      sendStaffAdvanceRejectedSms(mobile_number, full_name, result.rows[0].amount_requested, reason)
        .catch((err) => console.error('[SMS] sendStaffAdvanceRejectedSms failed:', err.message));
    }

    res.json({ status: 'success', data: result.rows[0] });
  } catch (err) {
    console.error('rejectAdvance error:', err);
    res.status(500).json({ status: 'error', message: 'Server error' });
  }
};

// GET /api/staff-wallet/advances
// Admin gets all advance requests
const getAllAdvances = async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT sa.*, sp.full_name, sp.staff_code, sp.gender, sp.advance_threshold_amount,
              COALESCE(sw.balance, 0) AS current_balance
       FROM staff_advances sa
       JOIN staff_profiles sp ON sp.staff_profile_id = sa.staff_profile_id
       LEFT JOIN staff_wallet sw ON sw.staff_profile_id = sp.staff_profile_id
       ORDER BY sa.requested_at DESC`
    );

    res.json({ status: 'success', data: result.rows });
  } catch (err) {
    console.error('getAllAdvances error:', err);
    res.status(500).json({ status: 'error', message: 'Server error' });
  }
};

// PATCH /api/staff-wallet/threshold/:staffProfileId
// Admin updates advance threshold for a specific staff member
const updateAdvanceThreshold = async (req, res) => {
  const { staffProfileId } = req.params;
  const { advance_threshold_amount } = req.body;

  if (advance_threshold_amount === undefined || advance_threshold_amount < 0) {
    return res.status(400).json({ status: 'error', message: 'Invalid threshold value' });
  }

  try {
    const result = await pool.query(
      `UPDATE staff_profiles 
       SET advance_threshold_amount = $1
       WHERE staff_profile_id = $2
       RETURNING staff_profile_id, full_name, advance_threshold_amount`,
      [advance_threshold_amount, staffProfileId]
    );

    if (!result.rows.length) {
      return res.status(404).json({ status: 'error', message: 'Staff profile not found' });
    }

    try {
      const reviewerName = await getReviewerName(req.user.user_id);
      await logActivity({
        actorUserId: req.user.user_id,
        actorName: reviewerName,
        actorRole: Array.isArray(req.user?.role) ? req.user.role[0] : String(req.user?.role),
        actionType: 'ADVANCE_THRESHOLD_UPDATED',
        entityType: 'STAFF',
        entityId: String(staffProfileId),
        details: { staff_name: result.rows[0].full_name, advance_threshold_amount },
      });
    } catch (logErr) {
      console.error('Activity log failed (updateAdvanceThreshold):', logErr.message);
    }

    res.json({ status: 'success', data: result.rows[0] });
  } catch (err) {
    console.error('updateAdvanceThreshold error:', err);
    // If column doesn't exist, provide a more helpful error message
    if (err.code === '42703') {
      return res.status(500).json({ status: 'error', message: 'advance_threshold_amount column does not exist in staff_profiles table' });
    }
    res.status(500).json({ status: 'error', message: 'Server error' });
  }
};

// GET /api/staff-wallet/advances/pending 
//Admin sees all pending advances

const getPendingAdvances = async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT sa.*, sp.full_name, sp.staff_code, sp.gender, sp.advance_threshold_amount,
              COALESCE(sw.balance, 0) AS current_balance
       FROM staff_advances sa
       JOIN staff_profiles sp ON sp.staff_profile_id = sa.staff_profile_id
       LEFT JOIN staff_wallet sw ON sw.staff_profile_id = sa.staff_profile_id
       WHERE sa.status = 'PENDING'
       ORDER BY sa.requested_at ASC`
    );

    res.json({ status: 'success', data: result.rows });
  } catch (err) {
    console.error('getPendingAdvances error:', err);
    res.status(500).json({ status: 'error', message: 'Server error' });
  }
};

// GET /api/staff-wallet/my-earnings-breakdown
// Staff views their own earnings ledger + summary (mirrors admin getCurrentEarningsBreakdown)
const getMyCurrentEarningsBreakdown = async (req, res) => {
  const page  = parseInt(req.query.page)  || 1;
  const limit = parseInt(req.query.limit) || 50;
  const offset = (page - 1) * limit;

  try {
    const profileRes = await pool.query(
      `SELECT sp.staff_profile_id, sp.full_name, sp.current_earnings
       FROM staff_profiles sp WHERE sp.user_id = $1`,
      [req.user.user_id]
    );
    if (profileRes.rows.length === 0) {
      return res.status(404).json({ status: 'error', message: 'Staff profile not found' });
    }
    const { staff_profile_id, full_name: staff_name, current_earnings } = profileRes.rows[0];

    const [summaryRes, advanceSumRes, countRes, ledgerRes, advancesRes] = await Promise.all([
      pool.query(`
        SELECT
          COALESCE(SUM(CASE WHEN category = 'STAFF_SALARY' THEN CASE WHEN transaction_type = 'DEBIT' THEN -amount ELSE amount END ELSE 0 END), 0) AS total_earned,
          COALESCE(SUM(CASE WHEN category = 'STAFF_SALARY_PAID' AND transaction_type = 'DEBIT'  THEN amount ELSE 0 END), 0) AS total_paid_out
        FROM transactions
        WHERE staff_profile_id = $1
          AND (category = 'STAFF_SALARY' OR category = 'STAFF_SALARY_PAID')
          AND status = 'COMPLETED'
      `, [staff_profile_id]),

      pool.query(`
        SELECT COALESCE(SUM(amount_requested), 0) AS total_advances_approved
        FROM staff_advances
        WHERE staff_profile_id = $1 AND status = 'APPROVED'
      `, [staff_profile_id]),

      pool.query(`
        SELECT COUNT(*) AS total_count
        FROM transactions
        WHERE staff_profile_id = $1
          AND (category = 'STAFF_SALARY' OR category = 'STAFF_SALARY_PAID')
          AND status = 'COMPLETED'
      `, [staff_profile_id]),

      pool.query(`
        SELECT *
        FROM (
          SELECT
            t.transaction_id,
            t.booking_id,
            t.category,
            t.amount,
            t.transaction_type,
            t.notes,
            t.created_at,
            SUM(
              CASE WHEN t.transaction_type = 'CREDIT' THEN t.amount ELSE -t.amount END
            ) OVER (
              ORDER BY t.created_at ASC, t.transaction_id ASC
              ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW
            ) AS running_balance,
            b.service_type,
            NULLIF(CONCAT_WS(' ', NULLIF(c.honorific, ''), c.full_name), '') AS client_name,
            NULLIF(CONCAT_WS(' ', NULLIF(p.honorific, ''), p.full_name), '')  AS patient_name,
            spt.notes    AS payout_notes,
            ba.account_nickname AS company_account_name,
            sba.bank_name       AS staff_bank_name,
            sba.account_number  AS staff_account_number
          FROM transactions t
          LEFT JOIN bookings b             ON t.booking_id = b.booking_id
          LEFT JOIN client_profiles c      ON b.client_id  = c.client_profile_id
          LEFT JOIN patient_profiles p     ON b.patient_id = p.patient_id
          LEFT JOIN staff_payments_tracking spt ON spt.transaction_id = t.transaction_id
          LEFT JOIN bank_accounts ba            ON spt.company_bank_account_id = ba.account_id
          LEFT JOIN staff_bank_accounts sba     ON spt.staff_bank_account_id = sba.staff_bank_account_id
          WHERE t.staff_profile_id = $1
            AND (t.category = 'STAFF_SALARY' OR t.category = 'STAFF_SALARY_PAID')
            AND t.status = 'COMPLETED'
        ) ledger
        ORDER BY created_at DESC, transaction_id DESC
        LIMIT $2 OFFSET $3
      `, [staff_profile_id, limit, offset]),

      pool.query(`
        SELECT advance_id, advance_code, amount_requested, status, requested_at, approved_at, reviewed_by_name,
               is_over_advance, over_advance_reason
        FROM staff_advances
        WHERE staff_profile_id = $1 AND status = 'APPROVED'
        ORDER BY approved_at DESC
      `, [staff_profile_id]),
    ]);

    const totalCount = parseInt(countRes.rows[0].total_count || 0);

    return res.status(200).json({
      status: 'success',
      data: {
        staff_name,
        summary: {
          current_earnings:        parseFloat(current_earnings || 0),
          total_earned:            parseFloat(summaryRes.rows[0].total_earned || 0),
          total_paid_out:          parseFloat(summaryRes.rows[0].total_paid_out || 0),
          total_advances_approved: parseFloat(advanceSumRes.rows[0].total_advances_approved || 0),
        },
        ledger:   ledgerRes.rows,
        advances: advancesRes.rows,
        pagination: {
          current_page: page,
          per_page:     limit,
          total_count:  totalCount,
          total_pages:  Math.ceil(totalCount / limit),
        },
      },
    });
  } catch (error) {
    console.error('getMyCurrentEarningsBreakdown Error:', error);
    return res.status(500).json({ status: 'error', message: 'Server error' });
  }
};

// GET /api/staff-wallet/my-salary-sheets
// Staff views the salary sheets (payout PDFs) generated for them. Company bank details are not exposed.
const getMySalarySheets = async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT spt.staff_payment_id, spt.amount_paid, spt.payment_method, spt.reference_number,
              spt.notes, spt.paid_at, spt.status, spt.salary_sheet_url, to_char(spt.salary_month, 'YYYY-MM') AS salary_month,
              sba.bank_name AS staff_bank_name
       FROM staff_payments_tracking spt
       JOIN staff_profiles sp ON sp.staff_profile_id = spt.staff_profile_id
       LEFT JOIN staff_bank_accounts sba ON spt.staff_bank_account_id = sba.staff_bank_account_id
       WHERE sp.user_id = $1 AND spt.salary_sheet_url IS NOT NULL
         AND spt.status IS DISTINCT FROM 'VOIDED'
       ORDER BY spt.paid_at DESC
       LIMIT 200`,
      [req.user.user_id]
    );
    res.json({ status: 'success', data: result.rows });
  } catch (err) {
    console.error('getMySalarySheets error:', err);
    res.status(500).json({ status: 'error', message: 'Server error' });
  }
};

// GET /api/staff-wallet/my-care-history
// Staff views every care profile (patient) / booking they have been assigned to, newest first.
const getMyCareHistory = async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT bsa.assignment_id, bsa.booking_id, bsa.service_start_date, bsa.service_end_date,
              bsa.status AS assignment_status,
              b.status AS booking_status, b.service_type, b.service_model,
              p.patient_id, NULLIF(CONCAT_WS(' ', NULLIF(p.honorific, ''), p.full_name), '') AS patient_name, p.age AS patient_age, p.gender AS patient_gender,
              NULLIF(CONCAT_WS(' ', NULLIF(c.honorific, ''), c.full_name), '') AS client_name
       FROM booking_staff_assignments bsa
       JOIN staff_profiles sp ON sp.staff_profile_id = bsa.staff_profile_id
       LEFT JOIN bookings b ON b.booking_id = bsa.booking_id
       LEFT JOIN patient_profiles p ON p.patient_id = b.patient_id
       LEFT JOIN client_profiles c ON c.client_profile_id = b.client_id
       WHERE sp.user_id = $1
       ORDER BY bsa.service_start_date DESC NULLS LAST
       LIMIT 500`,
      [req.user.user_id]
    );
    res.json({ status: 'success', data: result.rows });
  } catch (err) {
    console.error('getMyCareHistory error:', err);
    res.status(500).json({ status: 'error', message: 'Server error' });
  }
};

// POST /api/staff-wallet/give-over-advance/:staffProfileId
// Gives an advance that ignores the threshold / earnings / pending-request limits.
// Staff balance and current_earnings are allowed to go negative; future salary credits
// net against the debt and payouts stay blocked until the balance is positive again.
// Needs ADVANCE_OVER_GIVE plus the caller's own password. Deliberately silent: no
// WhatsApp/SMS is sent to the staff member.
const giveOverAdvance = async (req, res) => {
  const { staffProfileId } = req.params;
  const { amount, reason, password, date } = req.body || {};

  const advanceAmount = Number(amount);
  if (!Number.isFinite(advanceAmount) || advanceAmount <= 0) {
    return res.status(400).json({ status: 'error', message: 'Enter a valid advance amount.' });
  }
  const trimmedReason = String(reason || '').trim();
  if (!trimmedReason) {
    return res.status(400).json({ status: 'error', message: 'A reason is required for an over advance.' });
  }
  if (!password) {
    return res.status(400).json({ status: 'error', message: 'Password is required to confirm an over advance.' });
  }
  const parsedDate = parsePaymentDate(date);
  if (parsedDate.error) {
    return res.status(400).json({ status: 'error', message: parsedDate.error.replace('payment_date', 'date') });
  }
  const entryAt = parsedDate.ledgerTimestamp; // null = now

  let salaryMonth;
  try { salaryMonth = toDbMonthOr(req.body.salary_month, req.body.date); }
  catch (e) { return res.status(400).json({ status: 'error', message: e.message }); }

  let payment;
  try { payment = await advancePayment(req.body); }
  catch (e) { return res.status(e.httpStatus || 500).json({ status: 'error', message: e.message }); }

  const client = await pool.connect();
  try {
    const userRes = await pool.query('SELECT password_hash FROM users WHERE user_id = $1', [req.user.user_id]);
    const hash = userRes.rows[0]?.password_hash;
    if (!hash || !(await bcrypt.compare(String(password), hash))) {
      return res.status(401).json({ status: 'error', message: 'Incorrect password.' });
    }

    const reviewerName = await getReviewerName(req.user.user_id);

    await client.query('BEGIN');

    const profileRes = await client.query(
      `SELECT staff_profile_id, full_name, COALESCE(current_earnings, 0) AS current_earnings,
              advance_threshold_amount
       FROM staff_profiles WHERE staff_profile_id = $1 FOR UPDATE`,
      [staffProfileId]
    );
    if (!profileRes.rows.length) {
      await client.query('ROLLBACK');
      return res.status(404).json({ status: 'error', message: 'Staff profile not found' });
    }
    const profile = profileRes.rows[0];
    const earningsBefore = parseFloat(profile.current_earnings);
    const shortfall = Math.max(0, advanceAmount - Math.max(0, earningsBefore));

    const advanceRes = await client.query(
      `INSERT INTO staff_advances
         (staff_profile_id, amount_requested, status, requested_at, approved_at,
          reviewed_by_user_id, reviewed_by_name, is_over_advance, over_advance_reason, shortfall_amount)
       VALUES ($1, $2, 'APPROVED', COALESCE($7::timestamptz, NOW()), COALESCE($7::timestamptz, NOW()), $3, $4, true, $5, $6)
       RETURNING *`,
      [staffProfileId, advanceAmount, req.user.user_id, reviewerName, trimmedReason, shortfall, entryAt]
    );
    const advance = advanceRes.rows[0];

    // No floors: both figures may go negative.
    await client.query(
      `UPDATE staff_profiles SET current_earnings = COALESCE(current_earnings, 0) - $1
       WHERE staff_profile_id = $2`,
      [advanceAmount, staffProfileId]
    );
    await client.query(
      `INSERT INTO staff_wallet (staff_profile_id, balance, updated_at)
       VALUES ($1, $2, NOW())
       ON CONFLICT (staff_profile_id)
       DO UPDATE SET balance = staff_wallet.balance + EXCLUDED.balance, updated_at = NOW()`,
      [staffProfileId, -advanceAmount]
    );

    await client.query(
      `INSERT INTO staff_wallet_transactions (staff_profile_id, type, amount, reason, reference_id, created_at)
       VALUES ($1, 'DEBIT', $2, 'OVER_ADVANCE', $3, COALESCE($4::timestamptz, NOW()))`,
      [staffProfileId, advanceAmount, advance.advance_id, entryAt]
    );

    await client.query(
      `INSERT INTO transactions
        (staff_profile_id, category, transaction_type, amount, status, notes,
         reference_number, created_by, verified_by, created_at, salary_month, payment_method, bank_account_id)
       VALUES ($1, 'STAFF_ADVANCE', 'DEBIT', $2, 'COMPLETED', $3, $4, $5, $5, COALESCE($6::timestamptz, NOW()), $7::date, $8, $9)`,
      [
        staffProfileId,
        advanceAmount,
        `Over advance by ${reviewerName}: ${trimmedReason}`,
        advance.advance_id,
        req.user.user_id,
        entryAt,
        salaryMonth,
        payment.method,
        payment.accountId,
      ]
    );

    await client.query('COMMIT');

    try {
      await logActivity({
        actorUserId: req.user.user_id,
        actorName: reviewerName,
        actorRole: extractActorRole(req.user.role),
        actionType: 'OVER_ADVANCE_GIVEN',
        entityType: 'STAFF_ADVANCE',
        entityId: advance.advance_id,
        details: {
          staff_profile_id: staffProfileId,
          staff_name: profile.full_name,
          amount: advanceAmount,
          reason: trimmedReason,
          date: parsedDate.paymentDate,
          earnings_before: earningsBefore,
          earnings_after: earningsBefore - advanceAmount,
          shortfall,
        },
      });
    } catch (logErr) {
      console.error('Activity log failed (giveOverAdvance):', logErr.message);
    }

    return res.status(201).json({
      status: 'success',
      message: 'Over advance recorded',
      data: { ...advance, earnings_after: earningsBefore - advanceAmount },
    });
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (e) { /* ignore */ }
    console.error('giveOverAdvance error:', err);
    return res.status(500).json({ status: 'error', message: 'Server error while recording the over advance' });
  } finally {
    client.release();
  }
};

// GET /api/staff-wallet/over-advances/:staffProfileId
// Over advances given to one staff member (admin view, newest first).
const getStaffOverAdvances = async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT advance_id, advance_code, amount_requested AS amount, over_advance_reason AS reason,
              shortfall_amount, approved_at AS created_at, reviewed_by_name AS recorded_by
       FROM staff_advances
       WHERE staff_profile_id = $1 AND is_over_advance = true
       ORDER BY approved_at DESC`,
      [req.params.staffProfileId]
    );
    return res.json({ status: 'success', data: result.rows });
  } catch (err) {
    console.error('getStaffOverAdvances error:', err);
    return res.status(500).json({ status: 'error', message: 'Server error' });
  }
};

// GET /api/staff-wallet/staff-advances/:staffProfileId
// Every approved advance for one staff member (regular + over), newest first.
const getStaffAdvances = async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT advance_id, advance_code, amount_requested AS amount, is_over_advance,
              over_advance_reason AS reason, shortfall_amount, approved_at, requested_at,
              reviewed_by_name AS recorded_by
       FROM staff_advances
       WHERE staff_profile_id = $1 AND status = 'APPROVED'
       ORDER BY approved_at DESC NULLS LAST`,
      [req.params.staffProfileId]
    );
    return res.json({ status: 'success', data: result.rows });
  } catch (err) {
    console.error('getStaffAdvances error:', err);
    return res.status(500).json({ status: 'error', message: 'Server error' });
  }
};

const round2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
const colomboToday = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Colombo' });

// PATCH /api/staff-wallet/advances/:advanceId/correct   { amount?, date?, reason }
// Corrects the amount and/or date of an APPROVED advance in place. The wallet balance,
// current earnings, wallet history and the money-out ledger row all follow; the ledger
// row is stamped as edited. `date` is YYYY-MM-DD (time of day is kept). Needs ADVANCE_CORRECT.
const correctAdvance = async (req, res) => {
  const { advanceId } = req.params;
  const { amount, date, reason } = req.body || {};
  const trimmedReason = String(reason || '').trim();
  if (!trimmedReason) {
    return res.status(400).json({ status: 'error', message: 'A reason is required.' });
  }
  const hasAmount = amount !== undefined && amount !== null && amount !== '';
  const hasDate = date !== undefined && date !== null && date !== '';
  let newMonth = null;
  if (req.body?.salary_month) {
    try { newMonth = toDbMonth(req.body.salary_month); }
    catch (e) { return res.status(400).json({ status: 'error', message: e.message }); }
  }
  let newPayment = null;
  if (req.body?.payment_method) {
    try { newPayment = await advancePayment(req.body); }
    catch (e) { return res.status(e.httpStatus || 500).json({ status: 'error', message: e.message }); }
  }
  if (!hasAmount && !hasDate && !newMonth && !newPayment) {
    return res.status(400).json({ status: 'error', message: 'Change the amount, date or salary month.' });
  }
  let newAmount = null;
  if (hasAmount) {
    newAmount = round2(amount);
    if (!Number.isFinite(newAmount) || newAmount <= 0) {
      return res.status(400).json({ status: 'error', message: 'Enter a valid advance amount.' });
    }
  }
  if (hasDate) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(date)) || Number.isNaN(Date.parse(date))) {
      return res.status(400).json({ status: 'error', message: 'Enter a valid date.' });
    }
    if (String(date) > colomboToday()) {
      return res.status(400).json({ status: 'error', message: 'The advance date cannot be in the future.' });
    }
  }

  const client = await pool.connect();
  try {
    const actorName = await getReviewerName(req.user.user_id);
    await client.query('BEGIN');

    const advRes = await client.query(
      `SELECT * FROM staff_advances WHERE advance_id = $1 AND status = 'APPROVED' FOR UPDATE`,
      [advanceId]
    );
    if (!advRes.rows.length) {
      await client.query('ROLLBACK');
      return res.status(404).json({ status: 'error', message: 'Approved advance not found' });
    }
    const advance = advRes.rows[0];
    const staffProfileId = advance.staff_profile_id;
    const oldAmount = round2(advance.amount_requested);
    const finalAmount = hasAmount ? newAmount : oldAmount;
    const delta = round2(finalAmount - oldAmount);

    const oldDateRes = await client.query(
      `SELECT to_char(approved_at AT TIME ZONE 'Asia/Colombo', 'YYYY-MM-DD') AS d FROM staff_advances WHERE advance_id = $1`,
      [advanceId]
    );
    const oldDate = oldDateRes.rows[0]?.d || null;
    const dateChanged = hasDate && String(date) !== oldDate;

    if (delta === 0 && !dateChanged && !newMonth && !newPayment) {
      await client.query('ROLLBACK');
      return res.status(400).json({ status: 'error', message: 'Nothing changed.' });
    }

    if (delta !== 0) {
      await client.query(`SELECT 1 FROM staff_profiles WHERE staff_profile_id = $1 FOR UPDATE`, [staffProfileId]);

      // A normal advance may not take the wallet below zero (same rule as approving it);
      // an over advance is allowed to, as that is what it is.
      if (delta > 0 && !advance.is_over_advance) {
        const w = await client.query(`SELECT balance FROM staff_wallet WHERE staff_profile_id = $1`, [staffProfileId]);
        if (!w.rows.length || parseFloat(w.rows[0].balance) < delta) {
          await client.query('ROLLBACK');
          return res.status(400).json({
            status: 'error',
            message: 'Insufficient wallet balance for the higher amount. Give an over advance instead.',
          });
        }
      }

      await client.query(
        `INSERT INTO staff_wallet (staff_profile_id, balance, updated_at)
         VALUES ($1, $2, NOW())
         ON CONFLICT (staff_profile_id)
         DO UPDATE SET balance = staff_wallet.balance + EXCLUDED.balance, updated_at = NOW()`,
        [staffProfileId, -delta]
      );
      await client.query(
        `UPDATE staff_profiles SET current_earnings = COALESCE(current_earnings, 0) - $1
         WHERE staff_profile_id = $2`,
        [delta, staffProfileId]
      );
      await client.query(
        `UPDATE staff_wallet_transactions SET amount = $1
         WHERE reference_id::text = $2 AND reason IN ('ADVANCE_DEDUCTION', 'OVER_ADVANCE')`,
        [finalAmount, String(advanceId)]
      );
    }

    // Money-out ledger row: amount + date, stamped as edited
    const txSets = [];
    const txParams = [String(advanceId)];
    if (delta !== 0) {
      txParams.push(finalAmount);
      txSets.push(`original_amount = COALESCE(original_amount, amount)`, `amount = $${txParams.length}`);
    }
    if (dateChanged) {
      txParams.push(String(date));
      txSets.push(`created_at = (($${txParams.length}::date + (created_at AT TIME ZONE 'Asia/Colombo')::time) AT TIME ZONE 'Asia/Colombo')`);
    }
    if (newMonth) {
      txParams.push(newMonth);
      txSets.push(`salary_month = $${txParams.length}::date`);
    }
    if (newPayment) {
      txParams.push(newPayment.method, newPayment.accountId);
      txSets.push(`payment_method = $${txParams.length - 1}`, `bank_account_id = $${txParams.length}`);
    }
    txParams.push(req.user.user_id, actorName, trimmedReason);
    const n = txParams.length;
    await client.query(
      `UPDATE transactions
       SET ${txSets.join(', ')},
           edited_at = NOW(), edited_by = $${n - 2}, edited_by_name = $${n - 1},
           edit_reason = $${n}, edit_count = COALESCE(edit_count, 0) + 1
       WHERE category = 'STAFF_ADVANCE' AND reference_number = $1`,
      txParams
    );

    if (dateChanged) {
      await client.query(
        `UPDATE staff_wallet_transactions
         SET created_at = (($2::date + (created_at AT TIME ZONE 'Asia/Colombo')::time) AT TIME ZONE 'Asia/Colombo')
         WHERE reference_id::text = $1 AND reason IN ('ADVANCE_DEDUCTION', 'OVER_ADVANCE')`,
        [String(advanceId), String(date)]
      );
    }

    const earningsRes = await client.query(
      `SELECT COALESCE(current_earnings, 0) AS current_earnings FROM staff_profiles WHERE staff_profile_id = $1`,
      [staffProfileId]
    );
    const shortfall = advance.is_over_advance
      ? Math.max(0, finalAmount - Math.max(0, parseFloat(earningsRes.rows[0].current_earnings) + finalAmount))
      : advance.shortfall_amount;

    const updated = await client.query(
      `UPDATE staff_advances
       SET amount_requested = $1,
           shortfall_amount = $2,
           approved_at = CASE WHEN $3::date IS NULL THEN approved_at
                              ELSE (($3::date + (approved_at AT TIME ZONE 'Asia/Colombo')::time) AT TIME ZONE 'Asia/Colombo') END
       WHERE advance_id = $4
       RETURNING *`,
      [finalAmount, shortfall, dateChanged ? String(date) : null, advanceId]
    );
    // Keep requested_at from sitting after the (possibly earlier) approval date
    await client.query(
      `UPDATE staff_advances SET requested_at = approved_at WHERE advance_id = $1 AND requested_at > approved_at`,
      [advanceId]
    );

    await client.query('COMMIT');

    try {
      await logActivity({
        actorUserId: req.user.user_id,
        actorName,
        actorRole: extractActorRole(req.user.role),
        actionType: 'ADVANCE_CORRECTED',
        entityType: 'STAFF_ADVANCE',
        entityId: advanceId,
        details: {
          staff_profile_id: staffProfileId,
          advance_code: advance.advance_code,
          old_amount: oldAmount, new_amount: finalAmount,
          old_date: oldDate, new_date: dateChanged ? String(date) : oldDate,
          reason: trimmedReason,
        },
      });
    } catch (logErr) {
      console.error('Activity log failed (correctAdvance):', logErr.message);
    }

    return res.json({ status: 'success', message: 'Advance updated', data: updated.rows[0] });
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (e) { /* ignore */ }
    console.error('correctAdvance error:', err);
    return res.status(500).json({ status: 'error', message: 'Server error while updating the advance' });
  } finally {
    client.release();
  }
};

// DELETE /api/staff-wallet/advances/:advanceId   { reason }
// Deletes an APPROVED advance as if it was never given: the amount goes back to the
// wallet balance and current earnings, and the wallet-history and money-out ledger rows
// are removed. The activity log keeps the record. Needs ADVANCE_CORRECT.
const deleteAdvance = async (req, res) => {
  const { advanceId } = req.params;
  const trimmedReason = String((req.body || {}).reason || '').trim();
  if (!trimmedReason) {
    return res.status(400).json({ status: 'error', message: 'A reason is required.' });
  }

  const client = await pool.connect();
  try {
    const actorName = await getReviewerName(req.user.user_id);
    await client.query('BEGIN');

    const advRes = await client.query(
      `SELECT *, to_char(approved_at AT TIME ZONE 'Asia/Colombo', 'YYYY-MM-DD') AS approved_date
       FROM staff_advances WHERE advance_id = $1 AND status = 'APPROVED' FOR UPDATE`,
      [advanceId]
    );
    if (!advRes.rows.length) {
      await client.query('ROLLBACK');
      return res.status(404).json({ status: 'error', message: 'Approved advance not found' });
    }
    const advance = advRes.rows[0];
    const amount = round2(advance.amount_requested);

    await client.query(`SELECT 1 FROM staff_profiles WHERE staff_profile_id = $1 FOR UPDATE`, [advance.staff_profile_id]);

    await client.query(
      `INSERT INTO staff_wallet (staff_profile_id, balance, updated_at)
       VALUES ($1, $2, NOW())
       ON CONFLICT (staff_profile_id)
       DO UPDATE SET balance = staff_wallet.balance + EXCLUDED.balance, updated_at = NOW()`,
      [advance.staff_profile_id, amount]
    );
    await client.query(
      `UPDATE staff_profiles SET current_earnings = COALESCE(current_earnings, 0) + $1
       WHERE staff_profile_id = $2`,
      [amount, advance.staff_profile_id]
    );
    await client.query(
      `DELETE FROM staff_wallet_transactions
       WHERE reference_id::text = $1 AND reason IN ('ADVANCE_DEDUCTION', 'OVER_ADVANCE')`,
      [String(advanceId)]
    );
    await client.query(
      `DELETE FROM transactions WHERE category = 'STAFF_ADVANCE' AND reference_number = $1`,
      [String(advanceId)]
    );
    await client.query(`DELETE FROM staff_advances WHERE advance_id = $1`, [advanceId]);

    await client.query('COMMIT');

    try {
      await logActivity({
        actorUserId: req.user.user_id,
        actorName,
        actorRole: extractActorRole(req.user.role),
        actionType: 'ADVANCE_DELETED',
        entityType: 'STAFF_ADVANCE',
        entityId: advanceId,
        details: {
          staff_profile_id: advance.staff_profile_id,
          advance_code: advance.advance_code,
          amount,
          advance_date: advance.approved_date,
          was_over_advance: !!advance.is_over_advance,
          reason: trimmedReason,
        },
      });
    } catch (logErr) {
      console.error('Activity log failed (deleteAdvance):', logErr.message);
    }

    return res.json({ status: 'success', message: 'Advance deleted' });
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (e) { /* ignore */ }
    console.error('deleteAdvance error:', err);
    return res.status(500).json({ status: 'error', message: 'Server error while deleting the advance' });
  } finally {
    client.release();
  }
};

module.exports = {
  getStaffAdvances,
  correctAdvance,
  deleteAdvance,
  giveOverAdvance,
  getStaffOverAdvances,
  getMySalarySheets,
  getMyCareHistory,
  getMyWallet,
  getMyAdvances,
  requestAdvance,
  approveAdvance,
  rejectAdvance,
  getAllAdvances,
  updateAdvanceThreshold,
  getPendingAdvances,
  getMyCurrentEarningsBreakdown,
};