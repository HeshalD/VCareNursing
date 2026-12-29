const db = require('../config/db');
const { userHasPermission } = require('../middleware/authMiddleware');
const { sendSms } = require('../utils/sms');
const { sendBookingConfirmed, sendStaffNewAssignment } = require('../utils/metaWhatsapp');
const { logActivity } = require('../utils/activityLogger');
const { getBusinessDate, toDateStr, isFutureDate, enqueueScheduledAction, hasOpenAction } = require('../services/scheduledActions');
const { creditSalespersonForBooking } = require('../services/salespersonService');
const { normalizeRepeatDays } = require('../services/repeatDays');
const { conflictThreshold } = require('../services/staffAvailability');
const { CLOSED_ASSIGN_MESSAGE, isClosedBooking, lockBookingForStaffing } = require('../services/closedBookings');

function extractActorRole(role) {
  const raw = Array.isArray(role) ? role[0] : role;
  return typeof raw === 'string' ? raw.replace(/\{|\}/g, '').split(',')[0].trim() : String(raw);
}

// Shared with staff-app self-service (a nurse/caretaker viewing their own assignment
// bookings). SUPER_ADMIN always passes; other internal roles need the matching
// staff_permissions grant; anyone else is only allowed onto their own staff_profile_id.
async function canAccessStaffRecord(req, staff_profile_id, permissionKey) {
  const actorRole = extractActorRole(req.user.role);
  if (actorRole === 'SUPER_ADMIN') return true;

  // Includes permissions inherited from a custom role, not just direct grants.
  if (await userHasPermission(req.user, permissionKey)) return true;

  const ownProfile = await db.query('SELECT staff_profile_id FROM staff_profiles WHERE user_id = $1', [req.user.user_id]);
  return ownProfile.rows.length > 0 && String(ownProfile.rows[0].staff_profile_id) === String(staff_profile_id);
}

// Turn a stored/input time ("09:00", "09:00:00") into a friendly "9:00 AM" label.
// Returns '' for empty/invalid input so callers can fall back gracefully.
function formatTimeLabel(time) {
  if (!time) return '';
  const match = String(time).match(/^(\d{1,2}):(\d{2})/);
  if (!match) return '';
  let hours = parseInt(match[1], 10);
  const minutes = match[2];
  if (isNaN(hours)) return '';
  const period = hours >= 12 ? 'PM' : 'AM';
  hours = hours % 12 || 12;
  return `${hours}:${minutes} ${period}`;
}

/**
 * Applies the per-day pay/invoice decisions for a LIVE_IN assignment whose start
 * date is today or earlier. Runs on the caller's open transaction.
 *
 * pastDays: [{ service_date, pay, amount?, invoice, invoice_amount? }] — blank
 * amounts fall back to the staff member's daily rate / the booking's client rate.
 * Staff pay goes through applyBackdatedSwapPay (creates the attendance row, then
 * PAID or SKIPPED); client invoices through applyInvoiceDecision (INVOICED or
 * SKIPPED, drawn from the wallet). A day whose invoice was already decided (e.g. a
 * reassignment mid-booking) is left as it is and reported as skipped.
 */
async function applyAssignmentPastDays(client, { booking_id, assignment_id, startDateStr, businessDate, pastDays, notes, deciderUserId }) {
  // Lazy: bookingController pulls in a lot, and loading it at module load
  // risks a require cycle.
  const { applyBackdatedSwapPay, getDeciderName } = require('./dailyAttendanceController')._internal;
  const { applyInvoiceDecision } = require('./bookingController')._internal;
  const deciderName = await getDeciderName(deciderUserId);

  const pay = await applyBackdatedSwapPay(client, {
    booking_id, outgoing_staff_id: null, new_assignment_id: assignment_id,
    swap_date: startDateStr, business_date: businessDate,
    newStaffDays: pastDays.map((d) => ({ service_date: d.service_date, pay: d.pay, amount: d.pay ? d.amount : undefined })),
    reason: notes || null, deciderUserId, deciderName,
    label: 'Staff assigned with a past start date',
  });

  const invoices = [];
  for (const d of pastDays) {
    const decided = await client.query(
      `SELECT status FROM booking_daily_invoices
       WHERE booking_id = $1 AND service_date = $2
         AND shift_slot_id IS NULL AND assignment_id IS NULL AND reschedule_id IS NULL`,
      [booking_id, d.service_date]
    );
    if (decided.rows[0] && decided.rows[0].status !== 'PENDING') {
      invoices.push({ service_date: d.service_date, skipped: `already ${decided.rows[0].status.toLowerCase()}` });
      continue;
    }
    const { finalAmount } = await applyInvoiceDecision(client, {
      booking_id, service_date: d.service_date, approve: d.invoice,
      amount: d.invoice ? d.invoice_amount : undefined,
      deciderUserId, deciderName,
    });
    invoices.push({ service_date: d.service_date, action: d.invoice ? 'INVOICED' : 'SKIPPED', amount: finalAmount });
  }

  return { staff_pay: pay.new_staff, invoices };
}

/**
 * STAFF ASSIGNMENT CONTROLLER
 * Handles staff assignment to bookings after payment is recorded
 * Part of 3-step workflow: Record Payment → Convert to Booking → Assign Staff
 */

/**
 * Get assignment form data with payment and booking information
 * @desc    Retrieves quotation, payment info, and available staff for assignment form
 * @access  Private
 * @route   GET /api/bookings/:booking_id/assignment-form
 */
exports.getAssignmentFormData = async (req, res) => {
  try {
    const { booking_id } = req.params;

    // UUID validation
    const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    if (!uuidRegex.test(booking_id)) {
      return res.status(400).json({
        status: 'error',
        message: 'Invalid booking ID format'
      });
    }

    // Get booking with quotation details. For admin-direct bookings request_id is NULL
    // so we JOIN directly on client_profiles/patient_profiles for those fields too.
    const bookingQuery = `
      SELECT
        b.booking_id,
        b.request_id,
        b.client_id,
        b.patient_id,
        b.service_model,
        b.service_type,
        b.daily_rate AS booking_daily_rate,
        sr.active_quote_id AS quote_id,
        b.status AS booking_status,
        b.start_date,
        b.amount_quotated,
        b.amount_paid,
        b.is_hospitalized,
        b.hospital_name,
        q.estimate_number,
        COALESCE(NULLIF(b.daily_rate, 0), q.daily_rate) AS quote_daily_rate,
        q.qty_days,
        COALESCE(b.shift_rate, q.per_shift_rate) AS shift_rate,
        q.qty_shifts,
        q.total_amount,
        COALESCE(cp.wallet_balance, 0) AS wallet_balance,
        COALESCE(NULLIF(CONCAT_WS(' ', NULLIF(cp.honorific, ''), cp.full_name), ''), sr.payer_name) AS client_name,
        COALESCE(NULLIF(CONCAT_WS(' ', NULLIF(pp.honorific, ''), pp.full_name), ''), sr.patient_name) AS patient_name,
        sr.payer_mobile,
        sr.location_address,
        sr.coordinator_staff_id AS request_salesperson_id,
        req_sp.full_name AS request_salesperson_name
      FROM bookings b
      LEFT JOIN service_requests sr ON b.request_id = sr.request_id
      LEFT JOIN internal_staff req_sp ON req_sp.id = sr.coordinator_staff_id
      LEFT JOIN quotations q ON sr.active_quote_id = q.quote_id
      LEFT JOIN client_profiles cp ON b.client_id = cp.client_profile_id
      LEFT JOIN patient_profiles pp ON b.patient_id = pp.patient_id
      WHERE b.booking_id = $1
    `;
    const bookingResult = await db.query(bookingQuery, [booking_id]);

    if (bookingResult.rows.length === 0) {
      return res.status(404).json({
        status: 'error',
        message: 'Booking not found'
      });
    }

    const booking = bookingResult.rows[0];
    const quote_id = booking.quote_id;

    // Get payment summary (only applicable when a quotation exists)
    let paymentInfo = { total_verified: 0, payment_count: 0, last_payment_date: null };
    if (quote_id) {
      const paymentQuery = `
        SELECT
          COALESCE(SUM(CASE WHEN status = 'VERIFIED' THEN amount_received ELSE 0 END), 0) as total_verified,
          COUNT(*) as payment_count,
          MAX(payment_date) as last_payment_date
        FROM payment_tracking
        WHERE quote_id = $1
      `;
      const paymentResult = await db.query(paymentQuery, [quote_id]);
      paymentInfo = paymentResult.rows[0];
    }

    // Get current staff assignments for this booking
    const assignmentsQuery = `
      SELECT 
        bsa.assignment_id,
        bsa.staff_profile_id,
        bsa.daily_rate,
        bsa.service_start_date,
        bsa.service_end_date,
        bsa.amount_allocated,
        bsa.status,
        sp.full_name,
        sp.designation
      FROM booking_staff_assignments bsa
      JOIN staff_profiles sp ON bsa.staff_profile_id = sp.staff_profile_id
      WHERE bsa.booking_id = $1
        AND bsa.status = 'ACTIVE'
      ORDER BY bsa.service_start_date ASC
    `;
    const assignmentsResult = await db.query(assignmentsQuery, [booking_id]);
    const currentAssignments = assignmentsResult.rows;

    // Calculate total allocated — budget is now the client's shared wallet
    // balance (money is no longer pre-funded per booking; it's drawn down lazily
    // as days/shifts are actually invoiced, see walletService.drawWalletForBooking),
    // not this booking's own amount_paid.
    const totalAllocated = currentAssignments.reduce((sum, a) => sum + parseFloat(a.amount_allocated || 0), 0);
    const remainingBudget = parseFloat(booking.wallet_balance || 0) - totalAllocated;

    // Get available staff (service-team roles) with their profiles. A staff member whose
    // current_status is ASSIGNED can still be offered here if their existing commitment(s)
    // end before this booking's start date — current_status alone is a live snapshot and
    // doesn't reflect assignments that are scheduled to release the staff member in time.
    const staffQuery = `
      SELECT
        sp.staff_profile_id,
        sp.full_name,
        sp.designation,
        sp.current_status,
        sp.current_earnings,
        sp.average_rating,
        sp.total_reviews,
        sp.staff_code,
        u.mobile_number
      FROM staff_profiles sp
      JOIN users u ON sp.user_id = u.user_id
      WHERE sp.is_active = true
        AND u.role && ARRAY['NURSE'::user_role_enum, 'CARETAKER'::user_role_enum, 'NANNY'::user_role_enum, 'NURSING_ASSISTANT'::user_role_enum, 'PHYSIOTHERAPIST'::user_role_enum, 'COUNSELLOR'::user_role_enum]
        AND NOT EXISTS (
          SELECT 1
          FROM booking_staff_assignments bsa
          LEFT JOIN LATERAL (
            SELECT effective_date FROM scheduled_actions
            WHERE booking_id = bsa.booking_id
              AND action_type IN ('TERMINATION', 'COMPLETION')
              AND status = 'SCHEDULED'
            ORDER BY effective_date ASC
            LIMIT 1
          ) sa ON bsa.service_end_date IS NULL
          WHERE bsa.staff_profile_id = sp.staff_profile_id
            AND bsa.status IN ('ACTIVE', 'SCHEDULED')
            AND bsa.service_start_date <= $1::date
            AND (COALESCE(bsa.service_end_date, sa.effective_date) IS NULL
                 OR COALESCE(bsa.service_end_date, sa.effective_date) >= $1::date)
        )
      ORDER BY sp.full_name ASC
    `;
    const staffResult = await db.query(staffQuery, [booking.start_date || new Date()]);
    const availableStaff = staffResult.rows.map(s => ({
      staff_profile_id: s.staff_profile_id,
      staff_name: s.full_name,
      specialization: s.designation,
      current_status: s.current_status,
      current_earnings: parseFloat(s.current_earnings || 0),
      average_rating: s.average_rating !== null ? parseFloat(s.average_rating) : null,
      total_reviews: s.total_reviews !== null ? parseInt(s.total_reviews, 10) : 0,
      staff_code: s.staff_code,
      mobile_number: s.mobile_number
    }));

    return res.status(200).json({
      status: 'success',
      data: {
        booking: {
          booking_id: booking.booking_id,
          client_id: booking.client_id,
          patient_id: booking.patient_id,
          service_model: booking.service_model,
          booking_status: booking.booking_status,
          start_date: booking.start_date,
          estimate_number: booking.estimate_number,
          client_name: booking.client_name,
          patient_name: booking.patient_name,
          service_type: booking.service_type,
          quote_daily_rate: parseFloat(booking.quote_daily_rate || 0),
          qty_days: parseInt(booking.qty_days || 0, 10),
          shift_rate: parseFloat(booking.shift_rate || 0),
          qty_shifts: parseInt(booking.qty_shifts || 0, 10),
          amount_quotated: parseFloat(booking.amount_quotated),
          amount_paid: parseFloat(booking.amount_paid),
          total_amount: parseFloat(booking.total_amount),
          is_hospitalized: booking.is_hospitalized,
          hospital_name: booking.hospital_name,
          request_salesperson_id: booking.request_salesperson_id || null,
          request_salesperson_name: booking.request_salesperson_name || null
        },
        payment_info: {
          total_verified: parseFloat(paymentInfo.total_verified),
          payment_count: parseInt(paymentInfo.payment_count),
          last_payment_date: paymentInfo.last_payment_date
        },
        assignment_info: {
          current_assignments: currentAssignments.length,
          total_allocated: parseFloat(totalAllocated),
          remaining_budget: parseFloat(remainingBudget),
          can_add_staff: remainingBudget > 0
        },
        current_assignments: currentAssignments,
        available_staff: availableStaff
      }
    });
  } catch (error) {
    console.error('Error in getAssignmentFormData:', error);
    return res.status(500).json({
      status: 'error',
      message: 'Error retrieving assignment form data',
      error: error.message
    });
  }
};

/**
 * Create a new staff assignment for a booking
 * @desc    Assigns staff to booking, calculates service end date based on payment
 *          NOTE: Staff earnings are NOT updated here. Instead, the daily invoicing cron
 *          (dailyInvoicing.js) runs every day at 23:59 and:
 *          1. Queries booking_staff_assignments where TODAY falls between service_start_date and service_end_date
 *          2. Adds daily_rate to staff_profiles.current_earnings
 *          3. Creates STAFF_SALARY transactions for earnings tracking
 *          This ensures staff only earn money for days they actually work (no early termination issues).
 * @access  Private
 * @route   POST /api/bookings/:booking_id/assign-staff
 * @body    { staff_profile_id, service_start_date, daily_rate (optional), ot_rate (optional), notes (optional) }
 */
exports.assignStaffToBooking = async (req, res) => {
  try {
    const { booking_id } = req.params;
    const { staff_profile_id, service_start_date, service_start_time, assigned_hours, daily_rate, ot_rate, notes, salesperson_id } = req.body;
    const assigned_by = req.user.user_id;

    // UUID validation
    const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    if (!uuidRegex.test(booking_id) || !uuidRegex.test(staff_profile_id)) {
      return res.status(400).json({
        status: 'error',
        message: 'Invalid booking or staff ID format'
      });
    }

    // Required field validation
    if (!staff_profile_id || !service_start_date) {
      return res.status(400).json({
        status: 'error',
        message: 'staff_profile_id and service_start_date are required'
      });
    }

    // Validate service_start_date format
    const startDate = new Date(service_start_date);
    if (isNaN(startDate.getTime())) {
      return res.status(400).json({
        status: 'error',
        message: 'Invalid service_start_date format. Use YYYY-MM-DD'
      });
    }

    // Get booking with payment info
    const bookingQuery = `
      SELECT
        b.booking_id,
        b.request_id,
        b.client_id,
        b.service_model,
        b.status AS booking_status,
        b.daily_rate AS booking_daily_rate,
        sr.active_quote_id AS quote_id,
        b.amount_paid,
        q.total_amount,
        COALESCE(NULLIF(b.daily_rate, 0), q.daily_rate) AS quote_daily_rate,
        b.ot_rate AS booking_ot_rate,
        COALESCE(cp.wallet_balance, 0) AS wallet_balance
      FROM bookings b
      LEFT JOIN service_requests sr ON b.request_id = sr.request_id
      LEFT JOIN quotations q ON sr.active_quote_id = q.quote_id
      LEFT JOIN client_profiles cp ON b.client_id = cp.client_profile_id
      WHERE b.booking_id = $1
    `;
    const bookingResult = await db.query(bookingQuery, [booking_id]);

    if (bookingResult.rows.length === 0) {
      return res.status(404).json({
        status: 'error',
        message: 'Booking not found'
      });
    }

    const booking = bookingResult.rows[0];
    const isDirectBooking = booking.request_id === null;

    // Checked again under the booking lock before anything is written.
    if (isClosedBooking(booking.booking_status)) {
      return res.status(409).json({ status: 'error', message: CLOSED_ASSIGN_MESSAGE });
    }

    if (booking.service_model === 'SHIFT_BASED') {
      return res.status(400).json({
        status: 'error',
        message: 'SHIFT_BASED bookings are staffed per shift. Use POST /api/bookings/:booking_id/shift-slots/:shift_slot_id/assign-staff instead.'
      });
    }

    // Weekly repeat days (LIVE_IN only — a VISITING booking is a single visit). Only
    // touched when the caller sends the field, so other callers leave the booking's
    // existing setting alone. null = every day.
    const shouldSetRepeatDays = booking.service_model === 'LIVE_IN' && req.body.repeat_days !== undefined;
    let repeatDays = null;
    if (shouldSetRepeatDays) {
      try {
        repeatDays = normalizeRepeatDays(req.body.repeat_days);
      } catch (e) {
        return res.status(400).json({ status: 'error', message: e.message });
      }
    }

    const amount_paid = parseFloat(booking.amount_paid);
    const walletBalance = parseFloat(booking.wallet_balance || 0);

    // No payment gate: staff can be assigned before the quotation is paid. Money
    // is drawn from the client's wallet lazily as days/shifts are invoiced (see
    // walletService.drawWalletForBooking), so a payment recorded afterwards
    // simply funds the invoices as normal.

    // Get staff profile details
    const staffQuery = `
      SELECT
        sp.staff_profile_id,
        sp.current_status,
        sp.full_name,
        sp.designation
      FROM staff_profiles sp
      WHERE sp.staff_profile_id = $1
    `;
    const staffResult = await db.query(staffQuery, [staff_profile_id]);

    if (staffResult.rows.length === 0) {
      return res.status(404).json({
        status: 'error',
        message: 'Staff member not found or inactive'
      });
    }

    const staff = staffResult.rows[0];

    // The authoritative availability check (current_status re-read under a lock,
    // with the same lagging-status leniency this used to apply here unlocked) now
    // happens right before the insert, below — see the comment there for why.

    const staffDailyRate = daily_rate || parseFloat(booking.quote_daily_rate);

    const bookingOtRate = ot_rate !== undefined && ot_rate !== null
      ? parseFloat(ot_rate)
      : parseFloat(booking.booking_ot_rate || 500);

    if (!bookingOtRate || bookingOtRate <= 0) {
      return res.status(400).json({
        status: 'error',
        message: 'Invalid ot_rate. It must be greater than 0.'
      });
    }

    if (!staffDailyRate || staffDailyRate <= 0) {
      return res.status(400).json({
        status: 'error',
        message: 'Invalid daily rate. Quotation must have a valid daily rate configured.'
      });
    }

    // Snapshot of the client's shared wallet at assignment time — not a
    // reservation (other bookings for the same client can read the same
    // balance), just a budget figure for display/gating consistency with
    // getAssignmentFormData above. Real enforcement happens later, per
    // day/shift, via walletService.drawWalletForBooking.
    const amount_allocated = walletBalance;

    // If the start date is in the future, defer activation: the assignment is
    // created SCHEDULED (not billed/paid) and the cron flips it to ACTIVE on the day.
    const businessDate = await getBusinessDate(db);
    const startDateStr = toDateStr(service_start_date);
    const isFuture = isFutureDate(startDateStr, businessDate);

    // LIVE_IN started in the past (or today): the nightly run has already gone past
    // these days without this assignment, and it never goes back for them. The person
    // assigning decides each day here instead — pay the staff member? invoice the
    // client? — from the start date up to and including today (the cron skips any
    // day that already has a decision, so deciding today early is safe).
    let pastDays = [];
    if (req.body.past_days !== undefined && req.body.past_days !== null) {
      if (booking.service_model !== 'LIVE_IN' || isFuture) {
        return res.status(400).json({ status: 'error', message: 'past_days only applies to a LIVE_IN assignment starting today or earlier' });
      }
      if (!Array.isArray(req.body.past_days)) {
        return res.status(400).json({ status: 'error', message: 'past_days must be a list' });
      }
      const ISO = /^\d{4}-\d{2}-\d{2}$/;
      const seen = new Set();
      for (const d of req.body.past_days) {
        const date = String(d?.service_date || '').slice(0, 10);
        if (!ISO.test(date) || date < startDateStr || date > businessDate) {
          return res.status(400).json({ status: 'error', message: `${date || 'A day'} is outside the days being decided (${startDateStr} to ${businessDate}).` });
        }
        if (seen.has(date)) return res.status(400).json({ status: 'error', message: `${date} was sent twice` });
        if (typeof d.pay !== 'boolean' || typeof d.invoice !== 'boolean') {
          return res.status(400).json({ status: 'error', message: `${date} needs a yes/no for both staff pay and client invoice` });
        }
        seen.add(date);
        pastDays.push({ ...d, service_date: date });
      }
      // Same permissions as deciding these days one by one on the booking page.
      if (pastDays.length > 0) {
        for (const permissionKey of ['ATTENDANCE_CONFIRM_SALARY', 'BOOKING_CONFIRM_DAILY_INVOICE']) {
          if (!(await userHasPermission(req.user, permissionKey))) {
            return res.status(403).json({ status: 'error', message: `You need the ${permissionKey} permission to decide the past days.` });
          }
        }
      }
    }

    if (isFuture) {
      const alreadyScheduled = await hasOpenAction(db, booking_id, 'ASSIGNMENT_START');
      if (alreadyScheduled) {
        return res.status(400).json({
          status: 'error',
          message: 'A staff assignment is already scheduled for this booking.'
        });
      }
    }

    if (assigned_hours !== undefined && assigned_hours !== null && assigned_hours !== '') {
      const parsedHours = parseFloat(assigned_hours);
      if (Number.isNaN(parsedHours) || parsedHours <= 0) {
        return res.status(400).json({
          status: 'error',
          message: 'assigned_hours must be a positive number'
        });
      }
    }

    // Whether this booking has ever had staff before — only a genuinely first
    // assignment should sync bookings.start_date to service_start_date below. A
    // reassignment (e.g. after a pause/resume) reuses this same endpoint with a
    // later service_start_date; overwriting start_date there would erase the
    // booking's original epoch that CareTimeline's day-numbering and payment
    // calculations are anchored to.
    const priorAssignmentRes = await db.query(
      `SELECT 1 FROM booking_staff_assignments WHERE booking_id = $1 LIMIT 1`,
      [booking_id]
    );
    const isFirstAssignment = priorAssignmentRes.rows.length === 0;

    // Create assignment record — service_end_date is left null and set when the booking
    // ends (COMPLETED/TERMINATED) or a staff swap occurs
    const insertQuery = `
      INSERT INTO booking_staff_assignments
        (booking_id, staff_profile_id, assigned_on, assigned_by, daily_rate,
         service_start_date, service_start_time, assigned_hours, service_end_date, amount_allocated, status, notes)
      VALUES
        ($1, $2, NOW(), $3, $4, $5, $6, $7, NULL, $8, $9, $10)
      RETURNING
        assignment_id, booking_id, staff_profile_id, assigned_on, daily_rate,
        service_start_date, service_start_time, assigned_hours, service_end_date, amount_allocated, status
    `;

    const values = [
      booking_id,
      staff_profile_id,
      assigned_by,
      staffDailyRate,
      service_start_date,
      service_start_time || null,
      assigned_hours !== undefined && assigned_hours !== null && assigned_hours !== '' ? parseFloat(assigned_hours) : null,
      amount_allocated,
      isFuture ? 'SCHEDULED' : 'ACTIVE',
      notes || null
    ];

    // The AVAILABLE check above ran on an unlocked read — two requests arriving
    // close together (a double-click, a retried request) can both pass it before
    // either's UPDATE below commits, and both then insert a duplicate assignment
    // for the same staff member on the same booking. Everything from here to the
    // status flip runs on one connection, inside one transaction, with the staff
    // row locked for the duration — a second concurrent request blocks on the lock
    // and re-checks against what the first one just committed, instead of racing it.
    const assignClient = await db.pool.connect();
    let assignment;
    let pastDaysResult = null;
    try {
      await assignClient.query('BEGIN');

      // Booking before staff — the same lock order closing a booking uses.
      await lockBookingForStaffing(assignClient, booking_id);

      const lockedStaffRes = await assignClient.query(
        `SELECT current_status, can_dual_book FROM staff_profiles WHERE staff_profile_id = $1 FOR UPDATE`,
        [staff_profile_id]
      );
      if (lockedStaffRes.rows.length === 0) {
        await assignClient.query('ROLLBACK');
        return res.status(404).json({ status: 'error', message: 'Staff member not found' });
      }
      const lockedStatus = lockedStaffRes.rows[0].current_status;
      if (lockedStatus !== 'AVAILABLE') {
        // current_status is a live snapshot that only flips back to AVAILABLE when the
        // cron closes out an old assignment, so it lags a staff member whose other
        // commitment(s) will have ended before this booking's start date (or one who
        // was marked UNAVAILABLE for an unrelated reason and never had a conflicting
        // assignment at all). Only block on a genuine date-overlapping assignment
        // elsewhere — same rule this used to apply unlocked before the insert; now
        // re-verified under the lock so a concurrent request can't slip through it.
        const conflictRes = await assignClient.query(
          `SELECT 1
           FROM booking_staff_assignments bsa
           LEFT JOIN LATERAL (
               SELECT effective_date FROM scheduled_actions
               WHERE booking_id = bsa.booking_id
                 AND action_type IN ('TERMINATION', 'COMPLETION')
                 AND status = 'SCHEDULED'
               ORDER BY effective_date ASC
               LIMIT 1
           ) sa ON bsa.service_end_date IS NULL
           WHERE bsa.staff_profile_id = $1
             AND bsa.booking_id != $2
             AND bsa.status IN ('ACTIVE', 'SCHEDULED')
             AND bsa.service_start_date <= $3::date
             AND (COALESCE(bsa.service_end_date, sa.effective_date) IS NULL
                  OR COALESCE(bsa.service_end_date, sa.effective_date) >= $3::date)
           LIMIT 2`,
          [staff_profile_id, booking_id, toDateStr(service_start_date)]
        );
        // A dual-booking staff member (works several bookings a day) may hold any
        // number of overlapping commitments; everyone else may hold none.
        if (conflictRes.rows.length >= conflictThreshold(lockedStaffRes.rows[0].can_dual_book)) {
          await assignClient.query('ROLLBACK');
          return res.status(400).json({
            status: 'error',
            message: `${staff.full_name} is not available (status: ${lockedStatus})`
          });
        }
      }

      // Belt-and-braces alongside the lock above: catches a duplicate even if
      // current_status ever drifts out of sync with the assignment rows themselves.
      const dupRes = await assignClient.query(
        `SELECT 1 FROM booking_staff_assignments
         WHERE booking_id = $1 AND staff_profile_id = $2 AND status IN ('ACTIVE', 'SCHEDULED')
         LIMIT 1`,
        [booking_id, staff_profile_id]
      );
      if (dupRes.rows.length > 0) {
        await assignClient.query('ROLLBACK');
        return res.status(400).json({
          status: 'error',
          message: `${staff.full_name} already has an active or scheduled assignment on this booking.`
        });
      }

      const insertResult = await assignClient.query(insertQuery, values);
      assignment = insertResult.rows[0];

      // Reserve the staff member either way so they aren't double-booked.
      await assignClient.query(
        `UPDATE staff_profiles SET current_status = 'ASSIGNED' WHERE staff_profile_id = $1`,
        [staff_profile_id]
      );

      // Past-day decisions go in the same transaction: the assignment and the money
      // for its past days land together or not at all.
      if (pastDays.length > 0) {
        pastDaysResult = await applyAssignmentPastDays(assignClient, {
          booking_id, assignment_id: assignment.assignment_id, startDateStr, businessDate,
          pastDays, notes, deciderUserId: assigned_by,
        });
      }

      // Same transaction as the assignment, so the booking can never be left out of step with it.
      if (isFuture) {
        // Keep the booking's start_date in sync with the assignment, but only on a
        // genuinely first assignment — see isFirstAssignment above.
        if (isFirstAssignment) {
          await assignClient.query(
            `UPDATE bookings
             SET start_date = $2
             WHERE booking_id = $1`,
            [booking_id, service_start_date]
          );
        }

        await enqueueScheduledAction(assignClient, {
          booking_id,
          action_type: 'ASSIGNMENT_START',
          effective_date: startDateStr,
          payload: { assignment_id: assignment.assignment_id, staff_profile_id, ot_rate: bookingOtRate },
          created_by: assigned_by,
        });
      } else {
        await assignClient.query(
          isFirstAssignment
            ? `UPDATE bookings SET status = 'ACTIVE', ot_rate = $2, assigned_staff_id = $3, start_date = $4 WHERE booking_id = $1`
            : `UPDATE bookings SET status = 'ACTIVE', ot_rate = $2, assigned_staff_id = $3 WHERE booking_id = $1`,
          isFirstAssignment
            ? [booking_id, bookingOtRate, staff_profile_id, service_start_date]
            : [booking_id, bookingOtRate, staff_profile_id]
        );
      }

      if (shouldSetRepeatDays) {
        await assignClient.query(`UPDATE bookings SET repeat_days = $2 WHERE booking_id = $1`, [booking_id, repeatDays]);
      }

      await assignClient.query('COMMIT');
    } catch (e) {
      await assignClient.query('ROLLBACK');
      if (e.statusCode) return res.status(e.statusCode).json({ status: 'error', message: e.message });
      throw e;
    } finally {
      assignClient.release();
    }

    // Credit the client's salesperson (or, if the client has none, the one picked here). Idempotent and
    // best-effort — a credit failure must not undo a successful staff assignment.
    let salespersonCredit = null;
    {
      try {
        salespersonCredit = await creditSalespersonForBooking(db, {
          booking_id,
          salesperson_id,
          assigned_by,
        });
        if (salespersonCredit.credited) {
          logActivity({
            actorUserId: assigned_by,
            actorRole: extractActorRole(req.user?.role),
            actionType: 'SALESPERSON_CREDITED',
            entityType: 'booking',
            entityId: String(booking_id),
            details: { booking_id, salesperson_id: salespersonCredit.assignment.salesperson_id, credited_amount: salespersonCredit.credited_amount },
          }).catch((e) => console.error('[Salesperson] activity log error:', e.message));
        }
      } catch (e) {
        console.error('[Salesperson] credit during assignment failed:', e.message);
        salespersonCredit = { credited: false, error: e.message };
      }
    }

    (async () => {
      try {
        const [clientRes, bookingRes, staffMobileRes] = await Promise.all([
          db.query(
            `SELECT cp.full_name, u.mobile_number
             FROM bookings b
             JOIN client_profiles cp ON b.client_id = cp.client_profile_id
             JOIN users u ON cp.user_id = u.user_id
             WHERE b.booking_id = $1`,
            [booking_id]
          ),
          db.query(
            `SELECT
               COALESCE(NULLIF(CONCAT_WS(' ', NULLIF(pp.honorific, ''), pp.full_name), ''), sr.patient_name) AS patient_name,
               COALESCE(pp.medical_condition, sr.patient_condition) AS medical_condition,
               sr.location_address
             FROM bookings b
             LEFT JOIN service_requests sr ON b.request_id = sr.request_id
             LEFT JOIN patient_profiles pp ON b.patient_id = pp.patient_id
             WHERE b.booking_id = $1`,
            [booking_id]
          ),
          db.query(
            `SELECT u.mobile_number FROM staff_profiles sp JOIN users u ON sp.user_id = u.user_id WHERE sp.staff_profile_id = $1`,
            [staff_profile_id]
          ),
        ]);

        if (clientRes.rows.length === 0) return;

        const { full_name: clientName, mobile_number: clientMobile } = clientRes.rows[0];
        const { patient_name, medical_condition, location_address } = bookingRes.rows[0] || {};
        const staffMobile = staffMobileRes.rows[0]?.mobile_number;

        const formattedDate = new Date(service_start_date).toLocaleDateString('en-GB', {
          day: 'numeric', month: 'long', year: 'numeric'
        });
        const formattedTime = formatTimeLabel(service_start_time);
        // Staff template {{5}} reuses the start-date slot; append the time when set.
        const staffStartLabel = formattedTime ? `${formattedDate}, ${formattedTime}` : formattedDate;
        const staffProfileUrl = `https://vcarenursing.com/services/staff-profile/${staff_profile_id}`;
        const conditions = medical_condition || 'Not specified';
        const timeLine = formattedTime ? `\nStart Time: ${formattedTime}` : '';

        const clientSms = `Hi ${clientName}, your booking has been confirmed!\n\nStaff Member: ${staff.full_name}\nDate: ${formattedDate}${timeLine}\n\nView staff profile: ${staffProfileUrl}\n\nIf you need any changes, please contact us. - VCare Nursing`;
        const staffSms = `Hi ${staff.full_name}, you have been assigned to a new booking.\n\nPatient: ${patient_name || 'N/A'}\nLocation: ${location_address || 'N/A'}\nConditions: ${conditions}\nStart Date: ${formattedDate}${timeLine}\n\nLog in to the staff portal for full details. - VCare Nursing`;

        const results = await Promise.allSettled([
          sendBookingConfirmed(clientMobile, clientName, staff.full_name, formattedDate, staffProfileUrl),
          sendSms(clientMobile, clientSms, 'booking_confirmed'),
          ...(staffMobile ? [
            sendStaffNewAssignment(staffMobile, staff.full_name, patient_name || 'N/A', location_address || 'N/A', conditions, staffStartLabel),
            sendSms(staffMobile, staffSms, 'staff_new_assignment'),
          ] : []),
        ]);

        results.forEach((r, i) => {
          if (r.status === 'rejected') {
            const label = ['Client WA', 'Client SMS', 'Staff WA', 'Staff SMS'][i];
            console.error(`[BookingConfirmed] ${label} failed:`, r.reason?.message);
          }
        });
      } catch (e) {
        console.error('[BookingConfirmed] Notification error:', e.message);
      }
    })();

    (async () => {
      try {
        const actorUserId = req.user?.user_id;
        const actorRole = extractActorRole(req.user?.role);
        const nameRes = await db.query('SELECT full_name FROM staff_profiles WHERE user_id = $1', [actorUserId]);
        await logActivity({
          actorUserId,
          actorName: nameRes.rows[0]?.full_name || 'Admin',
          actorRole,
          actionType: 'STAFF_ASSIGNED',
          entityType: 'booking',
          entityId: null,
          details: {
            booking_id,
            assignment_id: assignment.assignment_id,
            staff_profile_id,
            staff_name: staff.full_name,
            service_start_date,
            service_end_date: assignment.service_end_date,
            amount_allocated: parseFloat(assignment.amount_allocated),
            scheduled: isFuture,
            ...(pastDaysResult ? { past_days: pastDaysResult } : {}),
          },
        });
      } catch (e) {
        console.error('[StaffAssignment] Activity log error:', e.message);
      }
    })();

    return res.status(201).json({
      status: 'success',
      scheduled: isFuture,
      past_days: pastDaysResult,
      message: isFuture
        ? `${staff.full_name} reserved. Assignment starts on ${startDateStr}.`
        : `${staff.full_name} assigned successfully`,
      data: {
        assignment_id: assignment.assignment_id,
        booking_id: assignment.booking_id,
        staff_name: staff.full_name,
        staff_profile_id: assignment.staff_profile_id,
        daily_rate: parseFloat(assignment.daily_rate),
        service_start_date: assignment.service_start_date,
        service_start_time: assignment.service_start_time,
        assigned_hours: assignment.assigned_hours !== null ? parseFloat(assignment.assigned_hours) : null,
        service_end_date: assignment.service_end_date,
        amount_allocated: parseFloat(assignment.amount_allocated),
        ot_rate: bookingOtRate,
        status: assignment.status
      },
      assignment_summary: {
        amount_paid: amount_paid,
        amount_allocated: amount_allocated
      },
      salesperson_credit: salespersonCredit
    });
  } catch (error) {
    console.error('Error in assignStaffToBooking:', error);
    return res.status(500).json({
      status: 'error',
      message: 'Error assigning staff to booking',
      error: error.message
    });
  }
};

/**
 * Get bookings for a specific staff member from assignment records
 * @desc    Returns assignment-centric booking list for worker app screens
 * @access  Private
 * @route   GET /api/assignments/staff/:staff_profile_id/bookings
 */
exports.getStaffAssignmentBookings = async (req, res) => {
  try {
    const { staff_profile_id } = req.params;

    const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    if (!uuidRegex.test(staff_profile_id)) {
      return res.status(400).json({
        status: 'error',
        message: 'Invalid staff profile ID format'
      });
    }

    if (!(await canAccessStaffRecord(req, staff_profile_id, 'VIEW_BOOKINGS'))) {
      return res.status(403).json({
        status: 'error',
        message: 'Not authorized to view this staff member\'s assignment bookings'
      });
    }

    const staffResult = await db.query(
      `SELECT staff_profile_id FROM staff_profiles WHERE staff_profile_id = $1`,
      [staff_profile_id]
    );

    if (staffResult.rows.length === 0) {
      return res.status(404).json({
        status: 'error',
        message: 'Staff profile not found'
      });
    }

    const query = `
      SELECT
        bsa.assignment_id,
        bsa.booking_id,
        bsa.staff_profile_id,
        bsa.daily_rate,
        bsa.service_start_date,
        bsa.service_start_time,
        bsa.service_end_date,
        bsa.amount_allocated,
        bsa.notes as assignment_notes,
        bsa.status as assignment_status,
        b.status as booking_status,
        CASE
          WHEN st.status = 'PENDING' THEN 'PENDING_TERMINATION'
          WHEN st.status = 'APPROVED' THEN 'TERMINATED'
          ELSE b.status
        END as status,
        b.start_date,
        b.scheduled_end_time,
        b.actual_end_time,
        b.service_model,
        COALESCE(b.service_type, sr.service_type) as service_type,
        b.ot_rate,
        NULLIF(CONCAT_WS(' ', NULLIF(cp.honorific, ''), cp.full_name), '') AS client_name,
        uc.mobile_number as client_mobile,
        COALESCE(NULLIF(CONCAT_WS(' ', NULLIF(pp.honorific, ''), pp.full_name), ''), sr.patient_name) as patient_name,
        NULLIF(CONCAT_WS(' ', NULLIF(pp.honorific, ''), pp.full_name), '') as patient_full_name,
        pp.age as patient_age,
        pp.gender as patient_gender,
        pp.medical_condition,
        pp.residential_address as patient_address,
        pp.emergency_contact_name,
        pp.emergency_contact_number,
        sr.payer_name,
        sr.payer_mobile,
        sr.location_address,
        sr.gps_coordinates,
        sr.remarks as service_remarks,
        st.status as termination_status,
        st.requested_end_date,
        st.reason as termination_reason,
        GREATEST((bsa.service_end_date - bsa.service_start_date), 0) as duration_days
      FROM booking_staff_assignments bsa
      JOIN bookings b ON bsa.booking_id = b.booking_id
      LEFT JOIN service_requests sr ON b.request_id = sr.request_id
      LEFT JOIN client_profiles cp ON b.client_id = cp.client_profile_id
      LEFT JOIN users uc ON cp.user_id = uc.user_id
      LEFT JOIN patient_profiles pp ON b.patient_id = pp.patient_id
      LEFT JOIN LATERAL (
        SELECT status, requested_end_date, reason
        FROM service_terminations
        WHERE booking_id = b.booking_id
        ORDER BY created_at DESC
        LIMIT 1
      ) st ON true
      WHERE bsa.staff_profile_id = $1
      ORDER BY bsa.assigned_on DESC, bsa.service_start_date DESC
    `;

    const result = await db.query(query, [staff_profile_id]);

    return res.status(200).json({
      status: 'success',
      count: result.rowCount,
      data: result.rows
    });
  } catch (error) {
    console.error('Error in getStaffAssignmentBookings:', error);
    return res.status(500).json({
      status: 'error',
      message: 'Error retrieving staff assignment bookings',
      error: error.message
    });
  }
};

/**
 * Get all staff assignments for a booking
 * @desc    Retrieves assignment history with staff details and status
 * @access  Private
 * @route   GET /api/bookings/:booking_id/assignments
 */
exports.getBookingAssignments = async (req, res) => {
  try {
    const { booking_id } = req.params;

    // UUID validation
    const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    if (!uuidRegex.test(booking_id)) {
      return res.status(400).json({
        status: 'error',
        message: 'Invalid booking ID format'
      });
    }

    // Verify booking exists
    const bookingQuery = `SELECT booking_id FROM bookings WHERE booking_id = $1 AND status <> 'TERMINATED'`;
    const bookingResult = await db.query(bookingQuery, [booking_id]);

    if (bookingResult.rows.length === 0) {
      return res.status(404).json({
        status: 'error',
        message: 'Booking not found'
      });
    }

    // Get all assignments for booking
    const assignmentsQuery = `
      SELECT
        bsa.assignment_id,
        bsa.booking_id,
        bsa.staff_profile_id,
        bsa.assigned_on,
        bsa.assigned_by,
        bsa.daily_rate,
        bsa.service_start_date,
        bsa.service_end_date,
        bsa.amount_allocated,
        bsa.status,
        bsa.notes,
        bsa.updated_at,
        bsa.shift_slot_id,
        ss.shift_number,
        ss.start_time as shift_start_time,
        ss.duration_hours as shift_duration_hours,
        ss.label as shift_label,
        sp.full_name as staff_name,
        sp.designation,
        u.email as assigned_by_email
      FROM booking_staff_assignments bsa
      JOIN staff_profiles sp ON bsa.staff_profile_id = sp.staff_profile_id
      LEFT JOIN users u ON bsa.assigned_by = u.user_id
      LEFT JOIN booking_shift_slots ss ON bsa.shift_slot_id = ss.shift_slot_id
      WHERE bsa.booking_id = $1
      ORDER BY bsa.service_start_date ASC
    `;

    const assignmentsResult = await db.query(assignmentsQuery, [booking_id]);
    const assignments = assignmentsResult.rows;

    // Calculate summary
    const totalAllocated = assignments.reduce((sum, a) => sum + parseFloat(a.amount_allocated || 0), 0);
    const activeCount = assignments.filter(a => a.status === 'ACTIVE').length;

    return res.status(200).json({
      status: 'success',
      data: {
        assignments: assignments.map(a => ({
          assignment_id: a.assignment_id,
          staff_name: a.staff_name,
          staff_profile_id: a.staff_profile_id,
          specialization: a.designation,
          daily_rate: parseFloat(a.daily_rate),
          service_start_date: a.service_start_date,
          service_end_date: a.service_end_date,
          days_allocated: Math.ceil((new Date(a.service_end_date) - new Date(a.service_start_date)) / (1000 * 60 * 60 * 24)),
          amount_allocated: parseFloat(a.amount_allocated),
          status: a.status,
          assigned_on: a.assigned_on,
          assigned_by_email: a.assigned_by_email,
          notes: a.notes,
          shift_slot_id: a.shift_slot_id,
          shift_number: a.shift_number,
          shift_start_time: a.shift_start_time,
          shift_duration_hours: a.shift_duration_hours ? parseFloat(a.shift_duration_hours) : null,
          shift_label: a.shift_label
        })),
        summary: {
          total_assignments: assignments.length,
          active_assignments: activeCount,
          total_allocated: parseFloat(totalAllocated.toFixed(2))
        }
      }
    });
  } catch (error) {
    console.error('Error in getBookingAssignments:', error);
    return res.status(500).json({
      status: 'error',
      message: 'Error retrieving staff assignments',
      error: error.message
    });
  }
};

/**
 * Update staff assignment (admin only)
 * @desc    Update assignment details like dates or rate
 * @access  Private (SUPER_ADMIN, COORDINATOR only)
 * @route   PUT /api/assignments/:assignment_id
 * @body    { service_start_date (optional), service_end_date (optional), daily_rate (optional), notes (optional) }
 */
exports.updateAssignment = async (req, res) => {
  try {
    const { assignment_id } = req.params;
    const { service_start_date, service_start_time, assigned_hours, service_end_date, daily_rate, notes } = req.body;

    // UUID validation
    const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    if (!uuidRegex.test(assignment_id)) {
      return res.status(400).json({
        status: 'error',
        message: 'Invalid assignment ID format'
      });
    }

    // Require at least one field to update
    if (!service_start_date && service_start_time === undefined && assigned_hours === undefined && !service_end_date && !daily_rate && !notes) {
      return res.status(400).json({
        status: 'error',
        message: 'At least one field is required for update'
      });
    }

    // Get current assignment. SCHEDULED ("scheduled to start") assignments are
    // editable too — their pay rate often needs fixing before the booking starts.
    const getQuery = `
      SELECT * FROM booking_staff_assignments
      WHERE assignment_id = $1 AND status IN ('ACTIVE', 'SCHEDULED')
    `;
    const getResult = await db.query(getQuery, [assignment_id]);

    if (getResult.rows.length === 0) {
      return res.status(404).json({
        status: 'error',
        message: 'Assignment not found'
      });
    }

    const assignment = getResult.rows[0];

    // A scheduled assignment's dates/hours are driven by its pending scheduled
    // action (swap/assign), so only the pay rate and notes may change here.
    if (assignment.status === 'SCHEDULED'
        && (service_start_date || service_start_time !== undefined || assigned_hours !== undefined || service_end_date)) {
      return res.status(409).json({
        status: 'error',
        message: 'Dates and hours of a scheduled assignment cannot be edited here. Only the pay rate and notes can be changed.'
      });
    }

    // An assignment's start date is anchored to the booking's start date (day 1 of the care
    // timeline). Moving it here would leave the two out of step, so the only supported way
    // to change it is the booking's "Correct start date" action.
    if (service_start_date) {
        const sameDay = String(service_start_date).slice(0, 10) === toDateStr(assignment.service_start_date);
        if (!sameDay) {
            return res.status(409).json({
                status: 'error',
                message: "An assignment's start date can't be changed here. Use \"Correct start date\" on the booking instead."
            });
        }
    }

    // Build update query dynamically
    let updateFields = [];
    let updateValues = [];
    let paramCount = 1;

    if (service_start_date) {
      const startDate = new Date(service_start_date);
      if (isNaN(startDate.getTime())) {
        return res.status(400).json({
          status: 'error',
          message: 'Invalid service_start_date format. Use YYYY-MM-DD'
        });
      }
      updateFields.push(`service_start_date = $${paramCount}`);
      updateValues.push(service_start_date);
      paramCount++;
    }

    if (service_start_time !== undefined) {
      updateFields.push(`service_start_time = $${paramCount}`);
      updateValues.push(service_start_time || null);
      paramCount++;
    }

    if (assigned_hours !== undefined) {
      if (assigned_hours !== null && assigned_hours !== '') {
        const parsedHours = parseFloat(assigned_hours);
        if (Number.isNaN(parsedHours) || parsedHours <= 0) {
          return res.status(400).json({
            status: 'error',
            message: 'assigned_hours must be a positive number'
          });
        }
        updateFields.push(`assigned_hours = $${paramCount}`);
        updateValues.push(parsedHours);
      } else {
        updateFields.push(`assigned_hours = $${paramCount}`);
        updateValues.push(null);
      }
      paramCount++;
    }

    if (service_end_date) {
      const endDate = new Date(service_end_date);
      if (isNaN(endDate.getTime())) {
        return res.status(400).json({
          status: 'error',
          message: 'Invalid service_end_date format. Use YYYY-MM-DD'
        });
      }
      updateFields.push(`service_end_date = $${paramCount}`);
      updateValues.push(service_end_date);
      paramCount++;
    }

    if (daily_rate) {
      if (daily_rate <= 0) {
        return res.status(400).json({
          status: 'error',
          message: 'Daily rate must be greater than 0'
        });
      }
      updateFields.push(`daily_rate = $${paramCount}`);
      updateValues.push(daily_rate);
      paramCount++;
    }

    if (notes) {
      updateFields.push(`notes = $${paramCount}`);
      updateValues.push(notes);
      paramCount++;
    }

    updateFields.push(`updated_at = NOW()`);

    // Add assignment_id as last parameter
    updateValues.push(assignment_id);

    const updateQuery = `
      UPDATE booking_staff_assignments 
      SET ${updateFields.join(', ')}
      WHERE assignment_id = $${paramCount}
      RETURNING *
    `;

    const updateResult = await db.query(updateQuery, updateValues);
    const updatedAssignment = updateResult.rows[0];

    (async () => {
      try {
        const actorUserId = req.user?.user_id;
        const actorRole = extractActorRole(req.user?.role);
        const nameRes = await db.query('SELECT full_name FROM staff_profiles WHERE user_id = $1', [actorUserId]);
        await logActivity({
          actorUserId,
          actorName: nameRes.rows[0]?.full_name || 'Admin',
          actorRole,
          actionType: 'ASSIGNMENT_UPDATED',
          entityType: 'staff_assignment',
          entityId: null,
          details: {
            assignment_id,
            ...(service_start_date && { service_start_date }),
            ...(service_end_date && { service_end_date }),
            ...(daily_rate && { daily_rate }),
            ...(notes && { notes }),
          },
        });
      } catch (e) {
        console.error('[StaffAssignment] Activity log error:', e.message);
      }
    })();

    return res.status(200).json({
      status: 'success',
      message: 'Assignment updated successfully',
      data: {
        assignment_id: updatedAssignment.assignment_id,
        service_start_date: updatedAssignment.service_start_date,
        service_start_time: updatedAssignment.service_start_time,
        assigned_hours: updatedAssignment.assigned_hours !== null ? parseFloat(updatedAssignment.assigned_hours) : null,
        service_end_date: updatedAssignment.service_end_date,
        daily_rate: parseFloat(updatedAssignment.daily_rate),
        amount_allocated: parseFloat(updatedAssignment.amount_allocated),
        status: updatedAssignment.status
      }
    });
  } catch (error) {
    console.error('Error in updateAssignment:', error);
    return res.status(500).json({
      status: 'error',
      message: 'Error updating assignment',
      error: error.message
    });
  }
};

/**
 * Deactivate/Complete staff assignment
 * @desc    Marks assignment as COMPLETED and soft deletes
 * @access  Private (SUPER_ADMIN, COORDINATOR only)
 * @route   DELETE /api/assignments/:assignment_id
 */
exports.completeAssignment = async (req, res) => {
  try {
    const { assignment_id } = req.params;

    // UUID validation
    const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    if (!uuidRegex.test(assignment_id)) {
      return res.status(400).json({
        status: 'error',
        message: 'Invalid assignment ID format'
      });
    }

    // Get assignment
    const getQuery = `
      SELECT bsa.*, sp.full_name as staff_name, sp.designation
      FROM booking_staff_assignments bsa
      JOIN staff_profiles sp ON bsa.staff_profile_id = sp.staff_profile_id
      WHERE bsa.assignment_id = $1 AND bsa.status = 'ACTIVE'
    `;
    const getResult = await db.query(getQuery, [assignment_id]);

    if (getResult.rows.length === 0) {
      return res.status(404).json({
        status: 'error',
        message: 'Assignment not found or already completed'
      });
    }

    const assignment = getResult.rows[0];

    // Update to COMPLETED status and soft delete
    const updateQuery = `
      UPDATE booking_staff_assignments 
      SET status = 'COMPLETED', updated_at = NOW()
      WHERE assignment_id = $1
      RETURNING *
    `;

    const updateResult = await db.query(updateQuery, [assignment_id]);
    const completedAssignment = updateResult.rows[0];

    (async () => {
      try {
        const actorUserId = req.user?.user_id;
        const actorRole = extractActorRole(req.user?.role);
        const nameRes = await db.query('SELECT full_name FROM staff_profiles WHERE user_id = $1', [actorUserId]);
        await logActivity({
          actorUserId,
          actorName: nameRes.rows[0]?.full_name || 'Admin',
          actorRole,
          actionType: 'ASSIGNMENT_COMPLETED',
          entityType: 'staff_assignment',
          entityId: null,
          details: {
            assignment_id,
            staff_name: assignment.staff_name,
            booking_id: assignment.booking_id,
          },
        });
      } catch (e) {
        console.error('[StaffAssignment] Activity log error:', e.message);
      }
    })();

    return res.status(200).json({
      status: 'success',
      message: `Assignment for ${assignment.staff_name} marked as completed`,
      data: {
        assignment_id: completedAssignment.assignment_id,
        staff_name: assignment.staff_name,
        designation: assignment.designation,
        status: completedAssignment.status,
        completed_at: completedAssignment.updated_at
      }
    });
  } catch (error) {
    console.error('Error in completeAssignment:', error);
    return res.status(500).json({
      status: 'error',
      message: 'Error completing assignment',
      error: error.message
    });
  }
};

module.exports = exports;
