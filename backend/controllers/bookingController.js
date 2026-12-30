const db = require('../config/db');
const bcrypt = require('bcrypt');
const sendEmail = require('../utils/email');
const { upload } = require('../config/cloudinaryConfig');
const { logActivity } = require('../utils/activityLogger');
const { normalizeClockTime } = require('../utils/clockTime');
const { buildAllocationHistory } = require('../services/staffChangeLog');
const { bookingChargeSql, bookingOverdueTableSql } = require('../services/clientFinancials');
const { conflictThreshold } = require('../services/staffAvailability');
const { settleWalletForDeletedTransactions } = require('../services/walletLedger');
const { dayCorrectionJoin, dayCorrectionColumns } = require('../utils/editedAmount');
const { sendClientTerminationRequested, sendClientTerminationApproved, sendStaffAssignmentTerminated, sendClientForceTerminated, sendStaffForceTerminated, sendStaffNewAssignment, sendClientStaffSwapped, sendClientWelcomeNew, sendCandidateProfile } = require('../utils/metaWhatsapp');
const { sendSms } = require('../utils/sms');
const { reconcileBookingDays, releaseDay, paidOnDay } = require('../services/dayAllocation');
const { createServiceInvoice, calculateShiftSlotCharge, checkAndFlagBookingOverdue, reverseStaffSalary, reverseServiceInvoice, cancelUnpaidServiceInvoice, isDayReallyUnpaid, releaseCancelledDaySurplus } = require('../services/billingService');
const {
    getBookingFinancialTotals,
    getBookingSettlementSnapshot,
    applyBookingSettlement,
    VALID_BOOKING_SETTLEMENT_ACTIONS
} = require('../services/bookingSettlement');
const {
    getBusinessDate,
    toDateStr,
    isFutureDate,
    enqueueScheduledAction,
    hasOpenAction,
    executeTermination,
    executeCompletion,
    dispatchScheduledAction,
    endAssignmentAt,
} = require('../services/scheduledActions');
const { computeRegFeeSplit, settleRegistrationFee } = require('../services/registrationFeeSplit');
const {
    applyPartialAttendanceTime,
    settleBoundaryPay,
    applyBackdatedSwapPay,
    boundaryDatesFor,
    getDeciderName: getAttendanceDeciderName,
} = require('./dailyAttendanceController')._internal;
const { userHasPermission } = require('../middleware/authMiddleware');
const { creditSalespersonForRegistration } = require('../services/clientSalespersonService');
const { maybeAutoCompleteVisitingBooking } = require('../services/visitingBookings');
const { closeActivePatternForPause } = require('../services/shiftPatternService');
const { createApprovedLeave, notifyLeaveApproved, markOnLeaveIfActiveToday, findLeaveConflicts } = require('../services/staffLeaveService');
const { drawWalletForBooking, getEarmarkedTotal } = require('../services/walletService');
const { chargeRegistrationFeeForBooking } = require('../services/registrationFeeService');
const { ensureRegFeeInvoiceDocs } = require('../services/regFeeInvoiceDocs');
const { warnIfRegistrationIncomplete, blockIfRegistrationMissing } = require('../services/registrationFeeGuard');
const { applyRegistrationChoice } = require('../services/regFeeAdminAction');
const { isServiceDay } = require('../services/repeatDays');
const { previewStartDateChange, applyStartDateChange } = require('../services/bookingStartDate');
const { previewScheduledStartChange, applyScheduledStartChange } = require('../services/bookingScheduledStart');
const { previewHandoffMove, applyHandoffMove } = require('../services/handoffMove');
const { previewLogoutCorrection, applyLogoutCorrection } = require('../services/logoutDateCorrection');
const { undecidedDaysResponse } = require('../services/undecidedDays');
const { FORCE_MANUAL_FOR_SWAP_SQL, restoreAutoInvoicingIfSwapResolved } = require('../services/invoicingMode');

function extractActorRole(role) {
    const raw = Array.isArray(role) ? role[0] : role;
    return typeof raw === 'string' ? raw.replace(/\{|\}/g, '').split(',')[0].trim() : String(raw);
}

async function getActorName(userId) {
    const result = await db.query('SELECT full_name FROM staff_profiles WHERE user_id = $1', [userId]);
    return result.rows[0]?.full_name || 'Admin';
}

// Middleware for handling payment slip upload
exports.uploadPaymentSlip = (req, res, next) => {
    console.log('Upload middleware called');
    upload.single('payment_slip')(req, res, (err) => {
        if (err) {
            console.error('Multer error:', err);
            return res.status(400).json({ message: 'File upload error: ' + err.message });
        }
        console.log('File upload middleware completed');
        next();
    });
};


const finalizeBookingState = async (req, res, nextStatus, actorLabel, includeTerminationLog = false) => {
    const { booking_id } = req.params;
    const {
        actual_end_time,
        effective_date,
        settlement_action,
        settlement_note,
        reason
    } = req.body || {};

    const client = await db.pool.connect();

    try {
        await client.query('BEGIN');

        // Resolve the chosen completion/termination date up front so the settlement snapshot
        // can project the balance through that date — not just what's been invoiced so far.
        const targetDateInput = effective_date || actual_end_time || null;

        const booking = await getBookingSettlementSnapshot(client, booking_id, targetDateInput);

        if (!booking) {
            await client.query('ROLLBACK');
            return res.status(404).json({
                status: 'error',
                message: 'Booking not found'
            });
        }

        if (['COMPLETED', 'TERMINATED'].includes(booking.status)) {
            await client.query('ROLLBACK');
            return res.status(400).json({
                status: 'error',
                message: `Booking is already ${booking.status}`
            });
        }

        const settlementBalance = parseFloat(booking.settlement_balance ?? booking.remaining_balance ?? 0);

        if (settlementBalance > 0 && !settlement_action) {
            await client.query('ROLLBACK');
            return res.status(400).json({
                status: 'error',
                message: 'settlement_action is required when there is a remaining balance',
                remaining_balance: settlementBalance,
                allowed_actions: VALID_BOOKING_SETTLEMENT_ACTIONS
            });
        }

        // Previously the allowed list was only echoed back in the error above and
        // never enforced, so an unrecognised action fell through and silently
        // behaved like a write-off. Now that each action moves money differently,
        // reject anything off the list outright.
        if (settlement_action && !VALID_BOOKING_SETTLEMENT_ACTIONS.includes(settlement_action)) {
            await client.query('ROLLBACK');
            return res.status(400).json({
                status: 'error',
                message: `Invalid settlement_action. Must be one of: ${VALID_BOOKING_SETTLEMENT_ACTIONS.join(', ')}`,
                allowed_actions: VALID_BOOKING_SETTLEMENT_ACTIONS
            });
        }

        if (settlementBalance > 0 && settlement_action === 'NO_REFUND' && !settlement_note) {
            await client.query('ROLLBACK');
            return res.status(400).json({
                status: 'error',
                message: 'settlement_note is required when waiving the balance as income',
                remaining_balance: settlementBalance
            });
        }

        // If the admin chose a future date, defer execution: leave the booking running
        // (still billed) and enqueue a scheduled_actions row the cron will execute on the day.
        const businessDate = await getBusinessDate(client);

        if (targetDateInput && isFutureDate(toDateStr(targetDateInput), businessDate)) {
            const actionType = nextStatus === 'COMPLETED' ? 'COMPLETION' : 'TERMINATION';

            const alreadyScheduled = await hasOpenAction(client, booking_id, actionType);
            if (alreadyScheduled) {
                await client.query('ROLLBACK');
                return res.status(400).json({
                    status: 'error',
                    message: `A ${actionType.toLowerCase()} is already scheduled for this booking.`
                });
            }

            let termination_id = null;
            if (includeTerminationLog) {
                const pendingTermRes = await client.query(
                    `SELECT termination_id FROM service_terminations WHERE booking_id = $1 AND status = 'PENDING' FOR UPDATE`,
                    [booking_id]
                );
                const terminationReason = reason || settlement_note || `${actorLabel} booking end (scheduled)`;

                if (pendingTermRes.rows.length > 0) {
                    termination_id = pendingTermRes.rows[0].termination_id;
                    await client.query(
                        `UPDATE service_terminations
                         SET status = 'SCHEDULED', end_date = $1, reason = COALESCE($2, reason)
                         WHERE termination_id = $3`,
                        [targetDateInput, terminationReason, termination_id]
                    );
                } else {
                    const insertRes = await client.query(
                        `INSERT INTO service_terminations (
                            booking_id, requested_by, urgency, requested_end_date, end_date, reason, status
                        ) VALUES ($1, 'ADMIN', 'FUTURE', $2, $2, $3, 'SCHEDULED')
                        RETURNING termination_id`,
                        [booking_id, targetDateInput, terminationReason]
                    );
                    termination_id = insertRes.rows[0].termination_id;
                }
            }

            await enqueueScheduledAction(client, {
                booking_id,
                action_type: actionType,
                effective_date: targetDateInput,
                payload: { settlement_action: settlement_action || 'NO_REFUND', settlement_note: settlement_note || null },
                reason: reason || null,
                termination_id,
                created_by: req.user?.user_id || null,
            });

            await client.query('COMMIT');

            return res.status(200).json({
                status: 'success',
                scheduled: true,
                message: `Booking ${nextStatus === 'COMPLETED' ? 'completion' : 'termination'} scheduled for ${toDateStr(targetDateInput)}. It stays active and billed until then.`,
                data: { booking_id, effective_date: toDateStr(targetDateInput), action_type: actionType }
            });
        }

        const endTime = targetDateInput ? new Date(targetDateInput) : new Date();

        // Closing with undecided days is allowed, but only on purpose.
        const undecided = await undecidedDaysResponse(client, {
            booking_id, through: toDateStr(endTime), confirmed: req.body?.confirm_undecided_days === true,
        });
        if (undecided.body) {
            await client.query('ROLLBACK');
            return res.status(409).json(undecided.body);
        }

        await client.query(
            `UPDATE bookings
             SET status = $1,
                 actual_end_time = $2
             WHERE booking_id = $3`,
            [nextStatus, endTime, booking_id]
        );

        // Free any staff tied to this booking. We key off the assignment record,
        // not bookings.assigned_staff_id, because a future-dated SCHEDULED assignment
        // reserves the staff (current_status = 'ASSIGNED') without ever setting
        // assigned_staff_id — that only happens when the cron activates it.
        await client.query(
            `UPDATE staff_profiles sp
             SET current_status = 'AVAILABLE'
             FROM booking_staff_assignments bsa
             WHERE bsa.booking_id = $1
               AND bsa.status IN ('ACTIVE', 'SCHEDULED')
               AND sp.staff_profile_id = bsa.staff_profile_id
               AND NOT EXISTS (
                 SELECT 1 FROM booking_staff_assignments o
                 WHERE o.staff_profile_id = sp.staff_profile_id AND o.booking_id <> $1
                   AND o.status IN ('ACTIVE', 'SCHEDULED')
               )`,
            [booking_id]
        );

        // Close those assignments (ACTIVE and not-yet-started SCHEDULED) with the end date.
        await client.query(
            `UPDATE booking_staff_assignments
             SET service_end_date = $1, status = 'COMPLETED'
             WHERE booking_id = $2 AND status IN ('ACTIVE', 'SCHEDULED')`,
            [toDateStr(endTime), booking_id]
        );

        // Cancel any pending future-assignment activation so the cron can't
        // re-reserve staff for a booking that has now ended.
        await client.query(
            `UPDATE scheduled_actions
             SET status = 'CANCELLED'
             WHERE booking_id = $1 AND action_type = 'ASSIGNMENT_START' AND status = 'SCHEDULED'`,
            [booking_id]
        );

        if (includeTerminationLog) {
            const pendingTermRes = await client.query(
                `SELECT termination_id
                 FROM service_terminations
                 WHERE booking_id = $1 AND status = 'PENDING'
                 FOR UPDATE`,
                [booking_id]
            );

            const terminationReason = reason || settlement_note || `${actorLabel} booking end`;

            if (pendingTermRes.rows.length > 0) {
                await client.query(
                    `UPDATE service_terminations
                     SET status = 'APPROVED',
                         end_date = $1,
                         reason = COALESCE($2, reason)
                     WHERE termination_id = $3`,
                    [endTime, terminationReason, pendingTermRes.rows[0].termination_id]
                );
            } else {
                await client.query(
                    `INSERT INTO service_terminations (
                        booking_id,
                        requested_by,
                        urgency,
                        requested_end_date,
                        end_date,
                        reason,
                        status
                    ) VALUES ($1, 'ADMIN', 'IMMEDIATE', $2, $3, $4, 'APPROVED')`,
                    [booking_id, endTime, endTime, terminationReason]
                );
            }
        }

        const settlementResult = await applyBookingSettlement(
            client,
            booking,
            settlement_action || 'NO_REFUND',
            settlement_note || null,
            reason || null,
            actorLabel
        );

        await client.query('COMMIT');

        try {
            const actorRole = Array.isArray(req.user.role) ? req.user.role[0] : req.user.role;
            const actorNameResult = await db.query('SELECT full_name FROM staff_profiles WHERE user_id = $1', [req.user.user_id]);
            const actorName = actorNameResult.rows[0]?.full_name || 'Admin';
            await logActivity({
                actorUserId: req.user.user_id,
                actorName,
                actorRole: typeof actorRole === 'string' ? actorRole.replace(/\{|\}/g, '').split(',')[0].trim() : String(actorRole),
                actionType: nextStatus === 'COMPLETED' ? 'BOOKING_COMPLETED' : 'BOOKING_TERMINATED',
                entityType: 'BOOKING',
                entityId: String(booking_id),
                details: {
                    booking_id,
                    client_name: booking.client_name,
                    status: nextStatus,
                    settlement_action: settlement_action || 'NO_REFUND',
                    remaining_balance: settlementResult.remaining_balance,
                    reason: reason || null,
                    closed_with_undecided_days: undecided.days.map(d => d.service_date),
                },
            });
        } catch (logErr) {
            console.error('Activity log failed (finalizeBookingState):', logErr.message);
        }

        // Fire-and-forget: notify assigned staff their assignment has ended
        if (booking.assigned_staff_id) {
            (async () => {
                try {
                    const endDateStr = endTime.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' });
                    const staffRes = await db.query(
                        `SELECT u.mobile_number, sp.full_name, COALESCE((SELECT NULLIF(CONCAT_WS(' ', NULLIF(pph.honorific, ''), pph.full_name), '') FROM patient_profiles pph WHERE pph.patient_id = sr.patient_id), sr.patient_name) AS patient_name
                         FROM staff_profiles sp
                         JOIN users u ON sp.user_id = u.user_id
                         LEFT JOIN bookings b ON b.booking_id = $2
                         LEFT JOIN service_requests sr ON sr.request_id = b.request_id
                         WHERE sp.staff_profile_id = $1`,
                        [booking.assigned_staff_id, booking_id]
                    );
                    if (staffRes.rows.length > 0) {
                        const { mobile_number, full_name, patient_name } = staffRes.rows[0];
                        const patientDisplay = patient_name || booking.client_name || 'the patient';
                        const smsText = nextStatus === 'COMPLETED'
                            ? `VCare: Hi ${full_name}, your assignment for ${patientDisplay} has been completed successfully on ${endDateStr}. Thank you for your dedication and service.`
                            : `VCare: Hi ${full_name}, your assignment for ${patientDisplay} has ended on ${endDateStr}. Please contact the VCare office to confirm your next steps.`;
                        await Promise.allSettled([
                            sendStaffAssignmentTerminated(mobile_number, full_name, patientDisplay, endDateStr),
                            sendSms(mobile_number, smsText, 'assignment_ended_staff'),
                        ]);
                    }
                } catch (e) {
                    console.error('[finalizeBookingState] Staff notification error:', e.message);
                }
            })();
        }

        return res.status(200).json({
            status: 'success',
            message: nextStatus === 'COMPLETED'
                ? 'Booking completed successfully.'
                : 'Booking terminated successfully.',
            data: {
                booking_id,
                status: nextStatus,
                actual_end_time: endTime,
                assigned_staff_id: booking.assigned_staff_id,
                client_id: booking.client_id,
                client_name: booking.client_name,
                remaining_balance: settlementResult.remaining_balance,
                wallet_deposited_amount: settlementResult.wallet_deposited_amount,
                settlement_action: settlement_action || 'NO_REFUND',
                settlement_note: settlement_note || null,
                reason: reason || null
            }
        });
    } catch (error) {
        await client.query('ROLLBACK');
        console.error(`${actorLabel} error:`, error);
        return res.status(500).json({
            status: 'error',
            message: `Failed to ${nextStatus === 'COMPLETED' ? 'complete' : 'terminate'} booking`
        });
    } finally {
        client.release();
    }
};

exports.completeBooking = async (req, res) => {
    return finalizeBookingState(req, res, 'COMPLETED', 'Admin complete booking', false);
};

exports.adminTerminateBooking = async (req, res) => {
    return finalizeBookingState(req, res, 'TERMINATED', 'Admin terminate booking', true);
};

/**
 * Puts a booking into PAUSED inside the caller's transaction, once its staff
 * assignments have already been closed. Shared by pauseBooking (an explicit pause)
 * and closeStaffAssignment (logging out the last staff member leaves nobody on the
 * booking, which pauses it from that day).
 *
 * A pre-existing scheduled TERMINATION/COMPLETION was computed assuming continuous
 * service — the pause invalidates it, so it's always cancelled (otherwise the cron
 * could fire it mid-pause). With `reschedule_end_date` it's re-enqueued at that date,
 * carrying over its settlement payload/reason (and service_terminations.end_date,
 * for a TERMINATION) so it behaves exactly like the original once it fires.
 */
const enterPauseInTxn = async (client, {
    booking_id, paused_date, resume_date = null, reason = null,
    reschedule_end_date = null, userId = null, userName = null,
}) => {
    const openFinalizationRes = await client.query(
        `SELECT * FROM scheduled_actions
         WHERE booking_id = $1 AND action_type IN ('TERMINATION', 'COMPLETION') AND status = 'SCHEDULED'
         FOR UPDATE`,
        [booking_id]
    );
    const openFinalization = openFinalizationRes.rows[0] || null;

    if (openFinalization) {
        await client.query(`UPDATE scheduled_actions SET status = 'CANCELLED' WHERE action_id = $1`, [openFinalization.action_id]);

        if (reschedule_end_date) {
            if (openFinalization.action_type === 'TERMINATION' && openFinalization.termination_id) {
                await client.query(
                    `UPDATE service_terminations SET end_date = $1 WHERE termination_id = $2`,
                    [reschedule_end_date, openFinalization.termination_id]
                );
            }
            await enqueueScheduledAction(client, {
                booking_id,
                action_type: openFinalization.action_type,
                effective_date: reschedule_end_date,
                payload: openFinalization.payload || {},
                reason: openFinalization.reason || null,
                termination_id: openFinalization.termination_id || null,
                created_by: userId,
            });
        }
    }

    // assigned_staff_id is a denormalized pointer to whoever's currently on the booking
    // (getAdminBookingDetail's current_staff reads it directly, not the live assignment
    // row) — must be cleared here or the UI keeps showing the just-freed staff member as
    // "current staff" after resume, hiding the Assign Staff button that's supposed to
    // reappear once there's genuinely no one assigned.
    await client.query(`UPDATE bookings SET status = 'PAUSED', assigned_staff_id = NULL WHERE booking_id = $1`, [booking_id]);

    const pauseRes = await client.query(
        `INSERT INTO booking_pauses (booking_id, paused_date, resume_date, reason, paused_by, paused_by_name)
         VALUES ($1, $2, $3, $4, $5, $6)
         RETURNING *`,
        [booking_id, paused_date, resume_date || null, reason || null, userId, userName]
    );

    return { pause: pauseRes.rows[0], openFinalization };
};

/**
 * @route   POST /api/bookings/:booking_id/pause
 * @desc    Client wants a temporary break in service (LIVE_IN/SHIFT_BASED only).
 *          Closes the current staff assignment(s)/shift pattern as of today (freeing
 *          the staff, same mechanics as termination), flips the booking to PAUSED —
 *          which drops it out of the cron's ACTIVE/OVERDUE processing entirely, so
 *          no billing or staff pay happens while paused — and logs a booking_pauses
 *          row. resume_date is a target/reminder only; resuming is always a manual
 *          admin action (see resumeBooking).
 *
 *          If the booking already has a scheduled TERMINATION/COMPLETION, that date
 *          was computed assuming continuous service and is now stale — it's always
 *          cancelled here (so the cron can't fire it mid-pause). When resume_date is
 *          set, the admin can choose to reschedule it to a new date in the same call
 *          (end_date_action='RESCHEDULE' + new_end_date) or explicitly leave the
 *          booking with no scheduled end (end_date_action='CLEAR', or just omitted).
 * @body    resume_date (optional, YYYY-MM-DD), reason (optional),
 *          end_date_action ('RESCHEDULE' | 'CLEAR', optional), new_end_date (required if RESCHEDULE)
 * @access  Private (SUPER_ADMIN, COORDINATOR)
 */
exports.pauseBooking = async (req, res) => {
    const { booking_id } = req.params;
    const { resume_date, reason, end_date_action, new_end_date } = req.body || {};

    if (end_date_action === 'RESCHEDULE' && (!resume_date || !new_end_date)) {
        return res.status(400).json({ status: 'error', message: 'new_end_date requires both resume_date and new_end_date' });
    }

    const client = await db.pool.connect();
    try {
        await client.query('BEGIN');

        const bookingRes = await client.query(
            `SELECT booking_id, status, service_model FROM bookings WHERE booking_id = $1 FOR UPDATE`,
            [booking_id]
        );
        if (bookingRes.rows.length === 0) {
            await client.query('ROLLBACK');
            return res.status(404).json({ status: 'error', message: 'Booking not found' });
        }
        const booking = bookingRes.rows[0];

        if (!['LIVE_IN', 'SHIFT_BASED'].includes(booking.service_model)) {
            await client.query('ROLLBACK');
            return res.status(400).json({ status: 'error', message: 'Only LIVE_IN and SHIFT_BASED bookings can be paused' });
        }
        if (!['ACTIVE', 'OVERDUE'].includes(booking.status)) {
            await client.query('ROLLBACK');
            return res.status(400).json({ status: 'error', message: `Booking cannot be paused while ${booking.status}` });
        }

        const businessDate = await getBusinessDate(client);

        if (booking.service_model === 'SHIFT_BASED') {
            await closeActivePatternForPause(client, booking_id, businessDate);
        } else {
            await client.query(
                `UPDATE staff_profiles sp
                 SET current_status = 'AVAILABLE'
                 FROM booking_staff_assignments bsa
                 WHERE bsa.booking_id = $1 AND bsa.status IN ('ACTIVE', 'SCHEDULED')
                   AND sp.staff_profile_id = bsa.staff_profile_id
                   AND NOT EXISTS (
                 SELECT 1 FROM booking_staff_assignments o
                 WHERE o.staff_profile_id = sp.staff_profile_id AND o.booking_id <> $1
                   AND o.status IN ('ACTIVE', 'SCHEDULED')
                   )`,
                [booking_id]
            );
            await client.query(
                `UPDATE booking_staff_assignments
                 SET service_end_date = $2, status = 'COMPLETED'
                 WHERE booking_id = $1 AND status IN ('ACTIVE', 'SCHEDULED')`,
                [booking_id, businessDate]
            );
            await client.query(
                `UPDATE scheduled_actions SET status = 'CANCELLED'
                 WHERE booking_id = $1 AND action_type = 'ASSIGNMENT_START' AND status = 'SCHEDULED'`,
                [booking_id]
            );
        }

        const pausedByName = await getActorName(req.user?.user_id);
        const { pause, openFinalization } = await enterPauseInTxn(client, {
            booking_id,
            paused_date: businessDate,
            resume_date,
            reason,
            reschedule_end_date: (resume_date && end_date_action === 'RESCHEDULE' && new_end_date) ? new_end_date : null,
            userId: req.user?.user_id || null,
            userName: pausedByName,
        });
        const pauseRes = { rows: [pause] };

        await client.query('COMMIT');

        try {
            await logActivity({
                actorUserId: req.user?.user_id,
                actorName: pausedByName,
                actorRole: extractActorRole(req.user?.role),
                actionType: 'BOOKING_PAUSED',
                entityType: 'BOOKING',
                entityId: String(booking_id),
                details: {
                    booking_id,
                    resume_date: resume_date || null,
                    reason: reason || null,
                    cancelled_finalization: openFinalization ? { action_type: openFinalization.action_type, was_effective_date: openFinalization.effective_date } : null,
                    rescheduled_end_date: (end_date_action === 'RESCHEDULE' && new_end_date) ? new_end_date : null,
                },
            });
        } catch (logErr) {
            console.error('Activity log failed (pauseBooking):', logErr.message);
        }

        res.status(200).json({ status: 'success', data: pauseRes.rows[0] });
    } catch (error) {
        await client.query('ROLLBACK');
        console.error('Pause booking error:', error);
        res.status(500).json({ status: 'error', message: 'Failed to pause booking' });
    } finally {
        client.release();
    }
};

/**
 * @route   POST /api/bookings/:booking_id/resume
 * @desc    Flips a PAUSED booking back to ACTIVE and closes its open booking_pauses
 *          row. Does not assign staff itself — the booking simply re-enters the same
 *          "no staff assigned yet" state a brand-new booking is in, so the existing
 *          Assign Staff / shift-pattern-creation flow handles staffing it for the
 *          resumed period (possibly with a different staff member than before).
 * @access  Private (SUPER_ADMIN, COORDINATOR)
 */
exports.resumeBooking = async (req, res) => {
    const { booking_id } = req.params;

    const client = await db.pool.connect();
    try {
        await client.query('BEGIN');

        const bookingRes = await client.query(
            `SELECT booking_id, status FROM bookings WHERE booking_id = $1 FOR UPDATE`,
            [booking_id]
        );
        if (bookingRes.rows.length === 0) {
            await client.query('ROLLBACK');
            return res.status(404).json({ status: 'error', message: 'Booking not found' });
        }
        if (bookingRes.rows[0].status !== 'PAUSED') {
            await client.query('ROLLBACK');
            return res.status(400).json({ status: 'error', message: 'Booking is not paused' });
        }

        const businessDate = await getBusinessDate(client);
        const resumedByName = await getActorName(req.user?.user_id);

        const pauseRes = await client.query(
            `UPDATE booking_pauses
             SET resumed_date = $2, resumed_by = $3, resumed_by_name = $4, resumed_at = NOW()
             WHERE booking_id = $1 AND resumed_at IS NULL
             RETURNING *`,
            [booking_id, businessDate, req.user?.user_id || null, resumedByName]
        );

        await client.query(`UPDATE bookings SET status = 'ACTIVE' WHERE booking_id = $1`, [booking_id]);

        await client.query('COMMIT');

        try {
            await logActivity({
                actorUserId: req.user?.user_id,
                actorName: resumedByName,
                actorRole: extractActorRole(req.user?.role),
                actionType: 'BOOKING_RESUMED',
                entityType: 'BOOKING',
                entityId: String(booking_id),
                details: { booking_id },
            });
        } catch (logErr) {
            console.error('Activity log failed (resumeBooking):', logErr.message);
        }

        res.status(200).json({ status: 'success', data: pauseRes.rows[0] || null });
    } catch (error) {
        await client.query('ROLLBACK');
        console.error('Resume booking error:', error);
        res.status(500).json({ status: 'error', message: 'Failed to resume booking' });
    } finally {
        client.release();
    }
};

/**
 * @route   POST /api/bookings/:booking_id/resume-with-staff
 * @desc    LIVE_IN only. Resumes a PAUSED booking directly onto a staff member, in
 *          one transaction, so a booking is never ACTIVE with nobody on it:
 *          - start date today        → assignment ACTIVE, booking ACTIVE.
 *          - start date in the past  → same, plus the admin's per-day decisions for
 *            the days from the start date up to yesterday, which the cron never
 *            processed because the booking was paused: staff pay (PAID/SKIPPED,
 *            optional amount) and the client's day invoice (INVOICED/SKIPPED).
 *            Today onward is left to the nightly run as usual.
 *          - start date in the future → assignment SCHEDULED and booking SCHEDULED
 *            ("scheduled to start"): the cron neither bills nor pays it, and the
 *            ASSIGNMENT_START action flips it ACTIVE and closes the pause on the day.
 * @body    staff_profile_id, service_start_date (YYYY-MM-DD), service_start_time?,
 *          daily_rate? (staff pay), ot_rate?, notes?,
 *          past_days?: [{ service_date, pay, amount?, invoice, invoice_amount? }]
 * @access  Private (BOOKING_RESUME; + ATTENDANCE_CONFIRM_SALARY / BOOKING_CONFIRM_DAILY_INVOICE for past days)
 */
exports.resumeWithStaff = async (req, res) => {
    const { booking_id } = req.params;
    const { staff_profile_id, service_start_date, service_start_time, daily_rate, ot_rate, notes } = req.body || {};
    const pastDays = Array.isArray(req.body?.past_days) ? req.body.past_days : [];

    const ISO = /^\d{4}-\d{2}-\d{2}$/;
    if (!staff_profile_id || !ISO.test(service_start_date || '')) {
        return res.status(400).json({ status: 'error', message: 'staff_profile_id and service_start_date (YYYY-MM-DD) are required' });
    }
    const needed = [
        pastDays.some(d => d?.pay === true || d?.pay === false) && 'ATTENDANCE_CONFIRM_SALARY',
        pastDays.some(d => d?.invoice === true || d?.invoice === false) && 'BOOKING_CONFIRM_DAILY_INVOICE',
    ].filter(Boolean);
    for (const permissionKey of needed) {
        if (!(await userHasPermission(req.user, permissionKey))) {
            return res.status(403).json({ status: 'error', message: `You need the ${permissionKey} permission to decide the past days.` });
        }
    }

    const fail = (statusCode, message) => { const err = new Error(message); err.statusCode = statusCode; return err; };
    const client = await db.pool.connect();
    try {
        await client.query('BEGIN');

        const bookingRes = await client.query(
            `SELECT b.booking_id, b.status, b.service_model, b.request_id, b.client_id, b.ot_rate,
                    COALESCE(NULLIF(b.daily_rate, 0), q.daily_rate) AS quote_daily_rate,
                    COALESCE(cp.wallet_balance, 0) AS wallet_balance
             FROM bookings b
             LEFT JOIN service_requests sr ON b.request_id = sr.request_id
             LEFT JOIN quotations q ON sr.active_quote_id = q.quote_id
             LEFT JOIN client_profiles cp ON b.client_id = cp.client_profile_id
             WHERE b.booking_id = $1
             FOR UPDATE OF b`,
            [booking_id]
        );
        const booking = bookingRes.rows[0];
        if (!booking) throw fail(404, 'Booking not found');
        if (booking.status !== 'PAUSED') throw fail(400, 'Booking is not paused');
        if (booking.service_model !== 'LIVE_IN') throw fail(400, 'Resuming onto a staff member here is for LIVE_IN bookings — use Resume for other types');
        // No payment gate (same as assignStaffToBooking): the quote may be paid later.

        const businessDate = await getBusinessDate(client);
        const pauseRes = await client.query(
            `SELECT pause_id, paused_date::text AS paused_date FROM booking_pauses
             WHERE booking_id = $1 AND resumed_at IS NULL ORDER BY paused_at DESC LIMIT 1 FOR UPDATE`,
            [booking_id]
        );
        const pause = pauseRes.rows[0] || null;
        if (pause && service_start_date < pause.paused_date) {
            throw fail(400, `The booking was paused on ${pause.paused_date} — the new staff member can't start before that.`);
        }

        const staffRes = await client.query(
            `SELECT sp.staff_profile_id, sp.full_name, sp.current_status, sp.can_dual_book, u.mobile_number
             FROM staff_profiles sp JOIN users u ON sp.user_id = u.user_id
             WHERE sp.staff_profile_id = $1 FOR UPDATE OF sp`,
            [staff_profile_id]
        );
        const staff = staffRes.rows[0];
        if (!staff) throw fail(404, 'Staff member not found');
        if (staff.current_status !== 'AVAILABLE') {
            // Same lagging-status leniency as assignStaffToBooking: only a genuine
            // date-overlapping assignment elsewhere blocks.
            const conflictRes = await client.query(
                `SELECT 1
                 FROM booking_staff_assignments bsa
                 LEFT JOIN LATERAL (
                     SELECT effective_date FROM scheduled_actions
                     WHERE booking_id = bsa.booking_id AND action_type IN ('TERMINATION', 'COMPLETION') AND status = 'SCHEDULED'
                     ORDER BY effective_date ASC LIMIT 1
                 ) sa ON bsa.service_end_date IS NULL
                 WHERE bsa.staff_profile_id = $1 AND bsa.booking_id != $2
                   AND bsa.status IN ('ACTIVE', 'SCHEDULED')
                   AND bsa.service_start_date <= $3::date
                   AND (COALESCE(bsa.service_end_date, sa.effective_date) IS NULL
                        OR COALESCE(bsa.service_end_date, sa.effective_date) >= $3::date)
                 LIMIT 2`,
                [staff_profile_id, booking_id, service_start_date]
            );
            if (conflictRes.rows.length >= conflictThreshold(staff.can_dual_book)) throw fail(400, `${staff.full_name} is not available (status: ${staff.current_status})`);
        }
        const dupRes = await client.query(
            `SELECT 1 FROM booking_staff_assignments
             WHERE booking_id = $1 AND staff_profile_id = $2 AND status IN ('ACTIVE', 'SCHEDULED') LIMIT 1`,
            [booking_id, staff_profile_id]
        );
        if (dupRes.rows.length > 0) throw fail(400, `${staff.full_name} already has an active or scheduled assignment on this booking.`);

        const staffDailyRate = Number(daily_rate) > 0 ? Number(daily_rate) : Number(booking.quote_daily_rate);
        if (!(staffDailyRate > 0)) throw fail(400, 'Enter a daily pay rate for the staff member.');
        const otRate = ot_rate !== undefined && ot_rate !== null && ot_rate !== '' ? Number(ot_rate) : Number(booking.ot_rate || 500);

        const isFuture = isFutureDate(service_start_date, businessDate);
        if (isFuture && pastDays.length > 0) throw fail(400, 'Past-day decisions only apply to a start date in the past.');

        const assignmentRes = await client.query(
            `INSERT INTO booking_staff_assignments
                (booking_id, staff_profile_id, assigned_on, assigned_by, daily_rate,
                 service_start_date, service_start_time, assigned_hours, service_end_date, status, notes)
             VALUES ($1, $2, NOW(), $3, $4, $5, $6, 24, NULL, $7, $8)
             RETURNING assignment_id`,
            [booking_id, staff_profile_id, req.user.user_id, staffDailyRate, service_start_date,
             service_start_time || null, isFuture ? 'SCHEDULED' : 'ACTIVE', notes || null]
        );
        const assignmentId = assignmentRes.rows[0].assignment_id;
        await client.query(`UPDATE staff_profiles SET current_status = 'ASSIGNED' WHERE staff_profile_id = $1`, [staff_profile_id]);

        const resumedByName = await getActorName(req.user?.user_id);
        let pastResult = null;

        if (isFuture) {
            await enqueueScheduledAction(client, {
                booking_id,
                action_type: 'ASSIGNMENT_START',
                effective_date: service_start_date,
                payload: { assignment_id: assignmentId, staff_profile_id, ot_rate: otRate },
                created_by: req.user.user_id,
            });
            await client.query(`UPDATE bookings SET status = 'SCHEDULED' WHERE booking_id = $1`, [booking_id]);
            // The pause stays open until the start actually happens (closed by
            // executeAssignmentStart); record the planned date on it meanwhile.
            if (pause) await client.query(`UPDATE booking_pauses SET resume_date = $2 WHERE pause_id = $1`, [pause.pause_id, service_start_date]);
        } else {
            await client.query(
                `UPDATE bookings SET status = 'ACTIVE', assigned_staff_id = $2, ot_rate = $3 WHERE booking_id = $1`,
                [booking_id, staff_profile_id, otRate]
            );
            if (pause) {
                await client.query(
                    `UPDATE booking_pauses
                     SET resumed_date = $2, resumed_by = $3, resumed_by_name = $4, resumed_at = NOW()
                     WHERE pause_id = $1`,
                    [pause.pause_id, service_start_date, req.user?.user_id || null, resumedByName]
                );
            }

            if (pastDays.length > 0) {
                // Up to and including today: the nightly run for today has usually already
                // happened (it runs at the start of the day), and it skips any day that
                // already has a decision, so deciding today here can't double-pay.
                const yesterday = businessDate;
                const deciderName = await getAttendanceDeciderName(req.user?.user_id);
                const seen = new Set();
                for (const d of pastDays) {
                    const date = String(d?.service_date || '').slice(0, 10);
                    if (!ISO.test(date) || date < service_start_date || date > yesterday) {
                        throw fail(400, `${date || 'A day'} is outside the past days being resumed (${service_start_date} to ${yesterday}).`);
                    }
                    if (seen.has(date)) throw fail(400, `${date} was sent twice`);
                    seen.add(date);
                }

                const pay = await applyBackdatedSwapPay(client, {
                    booking_id, outgoing_staff_id: null, new_assignment_id: assignmentId,
                    swap_date: service_start_date, business_date: yesterday,
                    newStaffDays: pastDays.filter(d => typeof d.pay === 'boolean')
                        .map(d => ({ service_date: d.service_date, pay: d.pay, amount: d.amount })),
                    reason: notes || null, deciderUserId: req.user.user_id, deciderName,
                    label: 'Resumed after pause',
                });

                const invoices = [];
                for (const d of pastDays.filter(x => typeof x.invoice === 'boolean')) {
                    // A day the pause itself refunded/skipped (the log-out was dated
                    // before this resume) goes back to PENDING so it can be decided
                    // again. The refund transaction stays in the ledger and is named in
                    // the row's notes; rows revoked by hand for other reasons are not
                    // touched and still block, as before.
                    await client.query(
                        `UPDATE booking_daily_invoices
                         SET notes = CONCAT_WS(' | ', NULLIF(notes, ''),
                                 'Refunded when the booking was paused' || COALESCE(' (reversal ' || reversal_transaction_id::text || ')', '') || '; decided again on resume'),
                             status = 'PENDING', reversal_transaction_id = NULL, revoked_at = NULL,
                             revoked_by_user_id = NULL, revoked_by_name = NULL, revoke_reason = NULL,
                             settlement_action = NULL, updated_at = NOW()
                         WHERE booking_id = $1 AND service_date = $2
                           AND shift_slot_id IS NULL AND assignment_id IS NULL AND reschedule_id IS NULL
                           AND ((status = 'REVOKED' AND revoke_reason LIKE 'Booking paused from %')
                             OR (status = 'SKIPPED' AND notes LIKE 'Booking paused from %'))`,
                        [booking_id, d.service_date]
                    );
                    const { finalAmount } = await applyInvoiceDecision(client, {
                        booking_id, service_date: d.service_date, approve: d.invoice,
                        amount: d.invoice ? d.invoice_amount : undefined,
                        deciderUserId: req.user.user_id, deciderName,
                    });
                    invoices.push({ service_date: d.service_date, action: d.invoice ? 'INVOICED' : 'SKIPPED', amount: finalAmount });
                }
                pastResult = { staff_pay: pay.new_staff, invoices };
            }
        }

        await client.query('COMMIT');

        try {
            await logActivity({
                actorUserId: req.user?.user_id,
                actorName: resumedByName,
                actorRole: extractActorRole(req.user?.role),
                actionType: 'BOOKING_RESUMED',
                entityType: 'BOOKING',
                entityId: String(booking_id),
                details: {
                    booking_id, staff_profile_id, staff_name: staff.full_name,
                    service_start_date, scheduled: isFuture, past_days: pastResult,
                },
            });
        } catch (logErr) {
            console.error('Activity log failed (resumeWithStaff):', logErr.message);
        }

        // Fire-and-forget: tell the staff member about the assignment.
        if (staff.mobile_number) {
            (async () => {
                try {
                    const infoRes = await db.query(
                        `SELECT COALESCE(NULLIF(CONCAT_WS(' ', NULLIF(p.honorific, ''), p.full_name), ''), 'the patient') AS patient_name,
                                COALESCE(sr.location_address, cp.primary_address, 'the client location') AS location,
                                COALESCE(p.medical_condition, 'None specified') AS conditions
                         FROM bookings b
                         LEFT JOIN service_requests sr ON b.request_id = sr.request_id
                         LEFT JOIN patient_profiles p ON b.patient_id = p.patient_id
                         LEFT JOIN client_profiles cp ON b.client_id = cp.client_profile_id
                         WHERE b.booking_id = $1`,
                        [booking_id]
                    );
                    const info = infoRes.rows[0] || {};
                    const startStr = new Date(`${service_start_date}T00:00:00`).toLocaleDateString('en-GB');
                    await Promise.allSettled([
                        sendStaffNewAssignment(staff.mobile_number, staff.full_name, info.patient_name, info.location, info.conditions, startStr),
                        sendSms(staff.mobile_number, `VCare: Hi ${staff.full_name}, you have an assignment for ${info.patient_name} at ${info.location} from ${startStr}. Please contact the VCare office for full details.`, 'staff_new_assignment'),
                    ]);
                } catch (e) {
                    console.error('[resumeWithStaff] notification error:', e.message);
                }
            })();
        }

        res.status(200).json({
            status: 'success',
            message: isFuture
                ? `${staff.full_name} is booked to start on ${service_start_date}. The booking is scheduled to start then — nothing is billed or paid until that day.`
                : `Booking resumed with ${staff.full_name} from ${service_start_date}.`,
            data: { booking_id, assignment_id: assignmentId, status: isFuture ? 'SCHEDULED' : 'ACTIVE', past_days: pastResult },
        });
    } catch (error) {
        await client.query('ROLLBACK');
        if (error.statusCode) return res.status(error.statusCode).json({ status: 'error', message: error.message });
        console.error('resumeWithStaff error:', error);
        res.status(500).json({ status: 'error', message: 'Failed to resume the booking' });
    } finally {
        client.release();
    }
};

/**
 * @route   GET /api/bookings/:booking_id/pauses
 * @desc    Full pause/resume history for a booking, most recent first.
 * @access  Private (SUPER_ADMIN, COORDINATOR, ACCOUNTS)
 */
exports.getBookingPauses = async (req, res) => {
    const { booking_id } = req.params;
    try {
        const result = await db.query(
            `SELECT * FROM booking_pauses WHERE booking_id = $1 ORDER BY paused_at DESC`,
            [booking_id]
        );
        res.status(200).json({ status: 'success', data: result.rows });
    } catch (error) {
        console.error('Get booking pauses error:', error);
        res.status(500).json({ status: 'error', message: 'Failed to fetch pause history' });
    }
};

// Refactored convertToBooking - ONLY creates booking (Step 2B)
// Payment recording happens separately (Step 2A via paymentTrackingController.recordPayment)
// Staff assignment happens separately (Step 2C via staffAssignmentController.assignStaffToBooking)
const convertToBookingInternal = async (req, res) => {
    // Only requires request_id and quote_id
    // Staff assignment and payment are handled in separate endpoints
    const { request_id, quote_id } = req.body;
    const client = await db.pool.connect();

    try {
        await client.query('BEGIN');

        // 1. Fetch Request Details
        const requestRes = await client.query('SELECT * FROM service_requests WHERE request_id = $1', [request_id]);

        if (requestRes.rows.length === 0) {
            await client.query('ROLLBACK');
            return res.status(404).json({ message: 'Request not found' });
        }

        const reqData = requestRes.rows[0];

        // Use the active_quote_id from service_requests if available, otherwise use the provided quote_id
        const bookingQuoteId = reqData.active_quote_id || quote_id;

        if (!bookingQuoteId) {
            await client.query('ROLLBACK');
            return res.status(400).json({ message: 'No quote ID provided and no active quote found in service request' });
        }

        // Fetch Quote Details
        const quoteRes = await client.query('SELECT * FROM quotations WHERE quote_id = $1', [bookingQuoteId]);

        if (quoteRes.rows.length === 0) {
            await client.query('ROLLBACK');
            return res.status(404).json({ message: 'Quote not found' });
        }

        const quoteData = quoteRes.rows[0];
        const registrationFeeAmount = parseFloat(quoteData.registration_fee || 0);
        // Calculate scheduled end time from start date + qty_days
        const startDate = new Date(reqData.start_date);
        const scheduledEndTime = new Date(startDate);
        scheduledEndTime.setDate(scheduledEndTime.getDate() + parseInt(quoteData.qty_days));

        // 2 & 3. Resolve the billing profile — prefer service_requests.client_id
        // (already set at request-creation time, or by payment recording via
        // getOrCreateClientProfileForQuotation) over a mobile-number lookup.
        // Falling back to mobile matching here as the primary path is what
        // spun up a duplicate client profile: a payer_mobile that differs
        // from the client's on-file number by even one digit (formatting,
        // typo) fails the lookup and silently creates a second profile +
        // user for the same person.
        let clientProfileId;
        if (reqData.client_id) {
            clientProfileId = reqData.client_id;
        } else {
            // SMART CHECK: Create User (Payer) if they don't exist
            let userId;
            const userCheck = await client.query('SELECT user_id FROM users WHERE mobile_number = $1', [reqData.payer_mobile]);

            if (userCheck.rows.length === 0) {
                const tempPassword = Math.random().toString(36).slice(-8);
                const hashedPassword = await bcrypt.hash(tempPassword, 12);

                const newUser = await client.query(
                    `INSERT INTO users (mobile_number, password_hash, email, role, is_active)
                     VALUES ($1, $2, $3, $4, $5) RETURNING user_id`,
                    [reqData.payer_mobile, hashedPassword, reqData.payer_email || null, ['CLIENT'], true]
                );
                userId = newUser.rows[0].user_id;
                reqData.tempPassword = tempPassword; // Store for the welcome SMS/WhatsApp after commit
            } else {
                userId = userCheck.rows[0].user_id;
            }

            // Create/Ensure Client Profile (Billing Profile)
            const profileCheck = await client.query('SELECT client_profile_id, is_registration_fee_paid FROM client_profiles WHERE user_id = $1', [userId]);

            if (profileCheck.rows.length === 0) {
                // The registration fee is settled below (chargeRegistrationFeeForBooking) —
                // a new profile starts unpaid and is only marked PAID once it really is.
                const newProfile = await client.query(
                    `INSERT INTO client_profiles
                       (user_id, full_name, primary_address, gender, client_type, company_name, honorific, is_registration_fee_paid, reg_fee_status)
                     VALUES ($1, $2, $3, $4::gender_enum, $5::client_type_enum, $6, $7, FALSE, 'PENDING') RETURNING client_profile_id`,
                    [
                        userId, reqData.payer_name, reqData.location_address,
                        reqData.payer_gender || null, reqData.client_type || 'INDIVIDUAL',
                        reqData.company_name || null, reqData.honorific || null,
                    ]
                );
                clientProfileId = newProfile.rows[0].client_profile_id;
            } else {
                clientProfileId = profileCheck.rows[0].client_profile_id;
            }
        }

        // 4. PATIENT LOGIC (The Fix for Proxy Mode)
        let patientId;

        if (reqData.patient_id) {
            // SCENARIO A: Existing Patient (e.g., Mr. Sunil was added manually)
            patientId = reqData.patient_id;
            // is_registration_fee_paid is set after the fee is settled (see below).
        } else {
            // SCENARIO B: New Lead (Auto-create Patient)
            // Prefer the emergency contact(s) captured on the request itself;
            // fall back to the payer's own name/number when none were given.
            const newPatient = await client.query(
                `INSERT INTO patient_profiles (client_id, full_name, age, gender, relationship_to_client, medical_condition, is_registration_fee_paid, special_remarks, residential_address, emergency_contact_name, emergency_contact_number, honorific)
                 VALUES ($1, $2, $3, $4::gender_enum, $5, $6, $11, $7, $8, $9, $10, $12) RETURNING patient_id`,
                [
                    clientProfileId, reqData.patient_name, reqData.patient_age, reqData.gender || null,
                    reqData.relationship_to_client, reqData.patient_condition, reqData.remarks, reqData.location_address,
                    reqData.emergency_contact_name || reqData.payer_name,
                    reqData.emergency_contact_number || reqData.payer_mobile,
                    registrationFeeAmount <= 0, // with a fee, flipped to TRUE once it is actually settled
                    reqData.patient_honorific || null,
                ]
            );
            patientId = newPatient.rows[0].patient_id;
        }

        // 6. Create Booking Record with PENDING status (No staff assignment yet)
        // NOTE: assigned_staff_id is NULL - staff assignment happens in separate step via staffAssignmentController
        // SHIFT_BASED bookings have no booking end date — billing is purely
        // shift-count-derived, never date-derived (see governing rule at the
        // top of this file's shift-billing section).
        const isShiftBasedBooking = (reqData.service_model || 'SHIFT_BASED') === 'SHIFT_BASED';
        const newBooking = await client.query(
            `INSERT INTO bookings (client_id, patient_id, service_type, service_model, start_date, assigned_staff_id, status, preferred_gender, request_id, service_mode, scheduled_end_time, actual_end_time, ot_rate, daily_rate, shift_rate, amount_quotated, amount_paid)
             VALUES ($1, $2, $3, $4::service_model_enum, $5, NULL, 'PENDING', $6::gender_preference_enum, $7, $8, $9, NULL, $10, $11, $12, $13, $14)
             RETURNING booking_id, booking_code`,
            [clientProfileId, patientId, reqData.service_type, reqData.service_model || 'SHIFT_BASED', reqData.start_date, reqData.preferred_gender || 'ANY', request_id, null, isShiftBasedBooking ? null : scheduledEndTime, 500.00, quoteData.daily_rate, quoteData.per_shift_rate, parseFloat(quoteData.total_amount || 0) - registrationFeeAmount, 0]
        );

        const bookingId = newBooking.rows[0].booking_id;
        const bookingCode = newBooking.rows[0].booking_code;

        // Hospital Care request: the patient is admitted, so open the booking as
        // hospitalized at that hospital (same state the Hospitalized toggle produces,
        // including the history row the care timeline reads).
        if (reqData.hospital_name) {
            await client.query(
                `UPDATE bookings SET is_hospitalized = TRUE, hospital_name = $1 WHERE booking_id = $2`,
                [reqData.hospital_name, bookingId]
            );
            await client.query(
                `INSERT INTO booking_hospitalizations (booking_id, hospital_name, started_date)
                 VALUES ($1, $2, $3)`,
                [bookingId, reqData.hospital_name, reqData.start_date]
            );
        }

        // The registration fee is its own obligation, separate from the service charges:
        // book it on this booking, link what was paid toward it on the quote, cover any
        // shortfall from the client's free wallet, and only mark the client PAID if it is
        // genuinely covered (see services/registrationFeeService).
        if (registrationFeeAmount > 0) {
            const regFee = await chargeRegistrationFeeForBooking(client, {
                client_id: clientProfileId,
                booking_id: bookingId,
                quote_id: bookingQuoteId,
                amount: registrationFeeAmount,
                reference: quoteData.estimate_number || bookingQuoteId,
                verified_by: req.user?.user_id || null,
            });
            const feeCovered = regFee.settled || (!regFee.voided && !regFee.charged && regFee.paidOnQuote <= 0.005);
            if (feeCovered) {
                await client.query(
                    `UPDATE patient_profiles SET is_registration_fee_paid = TRUE WHERE patient_id = $1`,
                    [patientId]
                );
            }
        }

        // Service-charge payments already made against this quote (before this
        // booking existed) already reached the client's wallet at payment time —
        // see paymentTrackingController.recordPayment, which credits the wallet
        // unconditionally, not just once a booking is linked. Nothing to mirror
        // into this booking's ledger here; it'll draw from the wallet lazily as
        // its days/shifts are actually invoiced (see walletService.drawWalletForBooking).

        // Same story for the wallet earmark: the service-charge money paid against
        // this quote went into the wallet before there was a booking to reserve it
        // for, so creditClientWallet could not earmark it. Claim those WALLET_TOPUP
        // rows for this booking now, so an early termination knows how much of the
        // wallet belongs to it.
        //
        // Capped at what this quote actually charges for service (total minus the
        // registration fee, which is settled on its own). Anything the client paid
        // beyond that is genuine overpayment and must stay unearmarked — free for
        // any of their bookings — which also matches the deliberate choice made by
        // recordAllocatedPayment's overflow→WALLET branch.
        const quoteServiceCap = Math.max(0, parseFloat(quoteData.total_amount || 0) - registrationFeeAmount);
        const walletTopupRes = await client.query(
            `SELECT transaction_id, amount FROM transactions
             WHERE quote_id = $1 AND category = 'WALLET_TOPUP' AND transaction_type = 'CREDIT'
               AND status = 'COMPLETED' AND earmarked_booking_id IS NULL
             ORDER BY created_at ASC`,
            [bookingQuoteId]
        );

        let earmarkTotal = 0;
        for (const row of walletTopupRes.rows) {
            const headroom = quoteServiceCap - earmarkTotal;
            if (headroom <= 0.005) break;
            const claimable = Math.min(parseFloat(row.amount) || 0, headroom);
            if (claimable <= 0.005) continue;
            earmarkTotal += claimable;
            // Only stamp rows fully inside the cap, so the audit trail never claims
            // a row that is partly overpayment.
            if (claimable >= (parseFloat(row.amount) || 0) - 0.005) {
                await client.query(
                    `UPDATE transactions SET earmarked_booking_id = $1 WHERE transaction_id = $2`,
                    [bookingId, row.transaction_id]
                );
            }
        }

        // Never reserve more than the wallet really holds free: the registration fee may
        // just have been drawn from it above.
        if (earmarkTotal > 0) {
            const walletNow = await client.query(
                `SELECT COALESCE(wallet_balance, 0) AS balance FROM client_profiles WHERE client_profile_id = $1`,
                [clientProfileId]
            );
            const freeWallet = parseFloat(walletNow.rows[0]?.balance || 0) - await getEarmarkedTotal(client, clientProfileId);
            earmarkTotal = Math.max(0, Math.min(earmarkTotal, freeWallet));
        }

        if (earmarkTotal > 0) {
            await client.query(
                `UPDATE bookings SET wallet_earmarked = COALESCE(wallet_earmarked, 0) + $1 WHERE booking_id = $2`,
                [earmarkTotal, bookingId]
            );
        }

        // 7. Update Quotation to link booking_id
        await client.query(
            `UPDATE quotations SET booking_id = $1 WHERE quote_id = $2`,
            [bookingId, bookingQuoteId]
        );

        // 7b. The quotation's products (e.g. the Transport Charges product) become
        // invoices on this booking — accepted now if the first payment hasn't already —
        // and are paid from the wallet money reserved above. Never blocks the booking.
        const { attachLinkedProductsToBooking } = require('./quoteController');
        const productInvoicing = await attachLinkedProductsToBooking(client, {
            serviceQuoteId: bookingQuoteId, bookingId, actorUserId: req.user?.user_id || null,
        });
        if (productInvoicing.warning) console.warn(`[convertToBooking] ${bookingId}: ${productInvoicing.warning}`);

        // 8. Update Service Request Status to 'BOOKING_CREATED'
        // Note: Service request remains open for payment recording phase
        await client.query(
            `UPDATE service_requests SET status = 'BOOKING_CREATED' WHERE request_id = $1`,
            [request_id]
        );

        // NOTE: Payment recording and staff assignment happen in SEPARATE steps
        // Step 2A (Payment): POST /api/quotations/:quote_id/record-payment (via paymentTrackingController)
        // Step 2B (This function): Create booking
        // Step 2C (Staff Assignment): POST /api/bookings/:booking_id/assign-staff (via staffAssignmentController)

        await client.query('COMMIT');

        // The conversion may have booked the registration fee on the ledger; give it its invoice
        // document now (no-op if one exists). Never blocks or fails the conversion.
        if (clientProfileId) ensureRegFeeInvoiceDocs({ clientId: clientProfileId }).catch(() => {});
        // The quotation moved forward, paid or not, so it has its combined invoice from here.
        require('./quoteController').ensureCombinedInvoice(bookingQuoteId)
            .catch((e) => console.error('[Invoice] Generation error (convertToBooking):', e.message));

        try {
            const actorName = await getActorName(req.user.user_id);
            await logActivity({
                actorUserId: req.user.user_id,
                actorName,
                actorRole: extractActorRole(req.user.role),
                actionType: 'BOOKING_CREATED',
                entityType: 'BOOKING',
                entityId: bookingId,
                details: {
                    booking_id: bookingId,
                    request_id,
                    quote_id: bookingQuoteId,
                    total_amount: parseFloat(quoteData.total_amount),
                },
            });
        } catch (logErr) {
            console.error('Activity log error:', logErr);
        }

        // Welcome a brand-new client: send their login id (mobile number) and temporary
        // password so they can sign in and set their own password — mirrors the staff
        // onboarding flow. Only fires when this conversion created the user account.
        if (reqData.tempPassword) {
            const welcomeSms = `Welcome to VCare Nursing, ${reqData.payer_name}! An account has been created for you. Log in at https://vcarenursing.com/login\n\nUsername (mobile): ${reqData.payer_mobile}\nTemporary password: ${reqData.tempPassword}\n\nYou'll be asked to set your own password on first login. - VCare Nursing`;

            Promise.allSettled([
                sendSms(reqData.payer_mobile, welcomeSms, 'client_welcome'),
                sendClientWelcomeNew(reqData.payer_mobile, reqData.payer_name)
            ]).then(([smsResult, waResult]) => {
                if (smsResult.status === 'rejected') console.error('Client welcome SMS failed:', smsResult.reason?.message);
                if (waResult.status === 'rejected') console.error('Client welcome WhatsApp failed:', waResult.reason?.message);
            });
        }

        // Return success with booking details for next step
        res.status(201).json({
            status: 'success',
            message: "Booking created successfully. Proceed to: (1) Record Payment, (2) Assign Staff.",
            data: {
                booking_id: bookingId,
                booking_code: bookingCode,
                status: 'PENDING',
                quote_id: bookingQuoteId,
                quotation_amount: parseFloat(quoteData.total_amount),
                product_invoicing: productInvoicing,
                next_steps: {
                    step_1: "Record client payment(s) via POST /api/quotations/:quote_id/record-payment",
                    step_2: "Assign staff to booking via POST /api/bookings/:booking_id/assign-staff"
                }
            }
        });

    } catch (error) {
        await client.query('ROLLBACK');
        console.error("Conversion Error:", error);
        res.status(500).json({ message: "Failed to convert lead to booking." });
    } finally {
        client.release();
    }
};

// Public convertToBooking function - Step 2B of three-step workflow
// Requires: request_id, quote_id
// Does NOT handle: Payment recording, Staff assignment
exports.convertToBooking = async (req, res) => {
    try {
        // Validate required fields
        const { request_id, quote_id } = req.body;
        if (!request_id) {
            return res.status(400).json({
                status: 'error',
                message: 'request_id is required'
            });
        }

        // Call the conversion logic (Step 2B)
        await convertToBookingInternal(req, res);
    } catch (error) {
        console.error("Booking conversion error:", error);
        res.status(500).json({
            status: 'error',
            message: "Failed to create booking."
        });
    }
};

/**
 * @route   GET /api/bookings/:booking_id
 * @desc    Get booking details (may include assignment form data for next step)
 * @access  Private
 */
exports.getByBookingID = async (req, res) => {
    const { booking_id } = req.params;

    try {
        // Simplified query first to test basic functionality
        const query = `
            SELECT
                b.booking_id,
                b.booking_code,
                b.service_type,
                b.service_model,
                b.start_date,
                b.status,
                b.preferred_gender,
                b.created_at,
                b.service_mode,
                b.scheduled_end_time,
                b.actual_end_time,
                b.ot_rate,
                b.daily_rate,
                b.is_hospitalized,
                b.hospital_name,
                c.client_profile_id,
                c.client_code,
                NULLIF(CONCAT_WS(' ', NULLIF(c.honorific, ''), c.full_name), '') AS client_name,
                c.primary_address as client_address,
                uc.mobile_number as client_mobile,
                p.patient_id,
                NULLIF(CONCAT_WS(' ', NULLIF(p.honorific, ''), p.full_name), '') as patient_name,
                p.age as patient_age,
                p.relationship_to_client,
                p.medical_condition,
                s.staff_profile_id,
                s.staff_code,
                s.full_name as staff_name,
                us.mobile_number as staff_mobile,
                s.profile_picture_url,
                us.email as staff_email,
                (SELECT bsa.service_start_time
                   FROM booking_staff_assignments bsa
                   WHERE bsa.booking_id = b.booking_id
                     AND bsa.status IN ('ACTIVE', 'SCHEDULED')
                   ORDER BY bsa.service_start_date DESC
                   LIMIT 1) as service_start_time,
                (SELECT COALESCE(json_agg(json_build_object(
                            'staff_profile_id', bsa.staff_profile_id,
                            'staff_code', sp.staff_code,
                            'full_name', sp.full_name,
                            'gender', sp.gender
                        ) ORDER BY sp.full_name), '[]')
                   FROM booking_staff_assignments bsa
                   JOIN staff_profiles sp ON bsa.staff_profile_id = sp.staff_profile_id
                   WHERE bsa.booking_id = b.booking_id
                     AND bsa.status = 'ACTIVE') as current_staff
            FROM bookings b
            LEFT JOIN client_profiles c ON b.client_id = c.client_profile_id
            LEFT JOIN users uc ON c.user_id = uc.user_id
            LEFT JOIN patient_profiles p ON b.patient_id = p.patient_id
            LEFT JOIN staff_profiles s ON b.assigned_staff_id = s.staff_profile_id
            LEFT JOIN users us ON s.user_id = us.user_id
            WHERE b.booking_id = $1
        `;

        console.log('Executing query for booking_id:', booking_id);
        const result = await db.query(query, [booking_id]);
        console.log('Query result:', result.rows);

        if (result.rows.length === 0) {
            return res.status(404).json({
                status: 'error',
                message: 'Booking not found'
            });
        }

        res.status(200).json({
            status: 'success',
            data: result.rows[0]
        });

    } catch (error) {
        console.error("Get Booking by ID Error:", error);
        console.error("Error details:", error.message);
        res.status(500).json({ message: 'Failed to fetch booking details' });
    }
};

/**
 * @route   GET /api/bookings/:booking_id/admin-detail
 * @desc    Get a consolidated admin view for one booking
 * @access  Private (SUPER_ADMIN, ADMIN, COORDINATOR, ACCOUNTS)
 */
exports.getAdminBookingDetail = async (req, res) => {
    const { booking_id } = req.params;

    const bookingQuery = `
        SELECT
            b.booking_id,
            b.booking_code,
            b.request_id,
            b.client_id,
            b.patient_id,
            b.service_type,
            b.service_model,
            b.service_mode,
            b.status,
            b.preferred_gender,
            b.start_date,
            b.scheduled_end_time,
            b.actual_end_time,
            b.created_at,
            b.assigned_staff_id,
            b.daily_rate,
            b.shift_rate,
            b.ot_rate,
            b.amount_quotated,
            b.amount_paid,
            b.wallet_earmarked,
            b.invoicing_mode,
            b.is_hospitalized,
            b.hospital_name,
            b.repeat_days,
            c.client_profile_id,
            c.client_code,
            NULLIF(CONCAT_WS(' ', NULLIF(c.honorific, ''), c.full_name), '') AS client_name,
            c.primary_address as client_address,
            c.wallet_balance,
            uc.mobile_number as client_mobile,
            uc.email as client_email,
            p.patient_id as resolved_patient_id,
            p.patient_code,
            NULLIF(CONCAT_WS(' ', NULLIF(p.honorific, ''), p.full_name), '') as patient_name,
            p.age as patient_age,
            p.relationship_to_client,
            p.medical_condition,
            p.residential_address as patient_address,
            s.staff_profile_id,
            s.staff_code,
            s.full_name as staff_name,
            us.mobile_number as staff_mobile,
            us.email as staff_email,
            s.profile_picture_url,
            sr.active_quote_id as quote_id,
            q.estimate_number,
            q.total_amount,
            q.daily_rate as quote_daily_rate,
            q.qty_days,
            q.registration_fee,
            (SELECT bsa.service_start_time
               FROM booking_staff_assignments bsa
               WHERE bsa.booking_id = b.booking_id
                 AND bsa.status IN ('ACTIVE', 'SCHEDULED')
               ORDER BY bsa.service_start_date DESC
               LIMIT 1) as service_start_time
        FROM bookings b
        LEFT JOIN client_profiles c ON b.client_id = c.client_profile_id
        LEFT JOIN users uc ON c.user_id = uc.user_id
        LEFT JOIN patient_profiles p ON b.patient_id = p.patient_id
        LEFT JOIN staff_profiles s ON b.assigned_staff_id = s.staff_profile_id
        LEFT JOIN users us ON s.user_id = us.user_id
        LEFT JOIN service_requests sr ON b.request_id = sr.request_id
        LEFT JOIN quotations q ON sr.active_quote_id = q.quote_id
        WHERE b.booking_id = $1
    `;

    try {
        const bookingResult = await db.query(bookingQuery, [booking_id]);

        if (bookingResult.rows.length === 0) {
            return res.status(404).json({
                status: 'error',
                message: 'Booking not found'
            });
        }

        const booking = bookingResult.rows[0];
        const quoteId = booking.quote_id;
        const clientId = booking.client_id;

        const [paymentHistoryResult, financialTotalsResult, assignmentHistoryResult, swapHistoryResult, terminationHistoryResult, invoiceSummaryResult, hospitalizationHistoryResult] = await Promise.all([
            db.query(
                `SELECT bpt.booking_payment_id as payment_id, 'BOOKING'::text as source_type, bpt.amount_received, bpt.payment_method, bpt.bank_account_id,
                        ba.account_nickname AS bank_account_name, ba.bank_name AS bank_account_bank,
                        bpt.cheque_number, bpt.cheque_date, bpt.reference_number, bpt.slip_url, bpt.status, bpt.payment_date, bpt.verified_at, bpt.verified_by, bpt.notes,
                        EXISTS (SELECT 1 FROM payment_receipts r
                                 WHERE r.source_type = 'BOOKING_PAYMENT' AND r.source_id = bpt.booking_payment_id
                                   AND r.voided_at IS NOT NULL) AS was_edited
                 FROM booking_payment_tracking bpt
                 LEFT JOIN bank_accounts ba ON ba.account_id = bpt.bank_account_id
                 WHERE bpt.booking_id = $1
                 ORDER BY bpt.payment_date DESC`,
                [booking_id]
            ),
                        getBookingFinancialTotals(db, booking_id),
            db.query(
                `SELECT
                    bsa.assignment_id,
                    bsa.booking_id,
                    bsa.staff_profile_id,
                    bsa.daily_rate,
                    bsa.service_start_date,
                    bsa.service_start_time,
                    bsa.assigned_hours,
                    bsa.service_end_date,
                    bsa.amount_allocated,
                    bsa.status,
                    bsa.notes,
                    bsa.assigned_on,
                    bsa.shift_slot_id,
                    bsa.reschedule_id,
                    ss.shift_number,
                    ss.start_time as shift_start_time,
                    ss.duration_hours as shift_duration_hours,
                    ss.label as shift_label,
                    sp.full_name,
                    sp.staff_code,
                    sp.designation,
                    sp.current_status
                 FROM booking_staff_assignments bsa
                 JOIN staff_profiles sp ON bsa.staff_profile_id = sp.staff_profile_id
                 LEFT JOIN booking_shift_slots ss ON bsa.shift_slot_id = ss.shift_slot_id
                 WHERE bsa.booking_id = $1
                 ORDER BY bsa.service_start_date ASC, bsa.assigned_on ASC`,
                [booking_id]
            ),
            db.query(
                `SELECT
                    ss.swap_id,
                    ss.swapped_at,
                    ss.swap_reason,
                    ss.arrival_time,
                    ss.billing_gap,
                    ss.old_staff_id,
                    ss.new_staff_id,
                    old_sp.full_name as old_staff_name,
                    new_sp.full_name as new_staff_name,
                    u.mobile_number as swapped_by_mobile
                 FROM staff_swaps ss
                 JOIN staff_profiles old_sp ON ss.old_staff_id = old_sp.staff_profile_id
                 JOIN staff_profiles new_sp ON ss.new_staff_id = new_sp.staff_profile_id
                 JOIN users u ON ss.swapped_by = u.user_id
                 WHERE ss.booking_id = $1
                 ORDER BY ss.swapped_at DESC`,
                [booking_id]
            ),
            db.query(
                `SELECT
                    st.termination_id,
                    st.termination_code,
                    st.requested_by,
                    st.urgency,
                    st.requested_end_date,
                    st.end_date,
                    st.reason,
                    st.rejection_reason,
                    st.status,
                    st.created_at,
                    st.end_date - CURRENT_DATE as days_until_end
                 FROM service_terminations st
                 WHERE st.booking_id = $1
                 ORDER BY st.created_at DESC`,
                [booking_id]
            ),
            quoteId
                ? db.query(
                    `SELECT
                        COUNT(*) as invoice_count,
                        COALESCE(SUM(amount), 0) as total_invoiced,
                        MAX(created_at) as last_invoice_at
                     FROM transactions
                     WHERE booking_id = $1
                       AND transaction_type = 'DEBIT'`,
                    [booking_id]
                )
                : Promise.resolve({ rows: [{ invoice_count: 0, total_invoiced: 0, last_invoice_at: null }] }),
            db.query(
                `SELECT hospitalization_id, hospital_name, started_date, ended_date
                 FROM booking_hospitalizations
                 WHERE booking_id = $1
                 ORDER BY started_date ASC`,
                [booking_id]
            )
        ]);

        const allocationHistory = await buildAllocationHistory(db, booking);

        const verifiedPaid = parseFloat(financialTotalsResult.total_paid || 0);
        const totalInvoiced = parseFloat(financialTotalsResult.total_invoiced || 0);
        const totalAmount = parseFloat(booking.total_amount || 0);
        const registrationFeeAmount = parseFloat(booking.registration_fee || 0);
        const walletBalance = parseFloat(booking.wallet_balance || 0);

        // Under the lazy wallet model service-charge money sits in the client's
        // shared wallet until a day/shift is actually invoiced. What THIS booking
        // can actually spend is its own reservation plus whatever in the wallet
        // isn't reserved by any booking — exactly the pool
        // walletService.drawWalletForBooking will draw from, so "shifts/days paid
        // for" lines up with what will really be funded. Another booking's earmark
        // is deliberately excluded.
        const earmarkedForThis = parseFloat(booking.wallet_earmarked || 0);
        const earmarkedTotalRes = await db.query(
            `SELECT COALESCE(SUM(wallet_earmarked), 0) AS earmarked FROM bookings WHERE client_id = $1`,
            [booking.client_id]
        );
        const unearmarked = Math.max(0, walletBalance - parseFloat(earmarkedTotalRes.rows[0]?.earmarked || 0));
        const walletAvailable = Math.min(walletBalance, earmarkedForThis + unearmarked);

        const remainingBalance = verifiedPaid - totalInvoiced;
        const remainingToInvoice = Math.max(remainingBalance, 0);
        // Overdue reflects real, already-incurred debt from when a charge was
        // invoiced and the wallet fell short at that moment — it doesn't
        // auto-clear just because the client has since topped up their wallet;
        // an admin applies that manually via the wallet-payoff action.
        const overdueAmount = verifiedPaid > totalInvoiced ? 0 : totalInvoiced - verifiedPaid;

        let daysRemaining = null;
        let overdueDays = null;
        const currentDailyRate = parseFloat(booking.daily_rate) || parseFloat(booking.quote_daily_rate) || 0;
        if (currentDailyRate > 0) {
            daysRemaining = walletAvailable / currentDailyRate;
            overdueDays = overdueAmount > 0 ? Math.ceil(overdueAmount / currentDailyRate) : 0;
        }

        res.status(200).json({
            status: 'success',
            data: {
                booking_summary: {
                    booking_id: booking.booking_id,
                    booking_code: booking.booking_code,
                    request_id: booking.request_id,
                    status: booking.status,
                    service_type: booking.service_type,
                    service_model: booking.service_model,
                    service_mode: booking.service_mode,
                    preferred_gender: booking.preferred_gender,
                    start_date: booking.start_date,
                    service_start_time: booking.service_start_time,
                    scheduled_end_time: booking.scheduled_end_time,
                    actual_end_time: booking.actual_end_time,
                    created_at: booking.created_at,
                    daily_rate: booking.daily_rate,
                    shift_rate: booking.shift_rate,
                    ot_rate: booking.ot_rate,
                    amount_quotated: booking.amount_quotated,
                    amount_paid: booking.amount_paid,
                    invoicing_mode: booking.invoicing_mode,
                    is_hospitalized: booking.is_hospitalized,
                    hospital_name: booking.hospital_name,
                    // LIVE_IN weekly repeat days (0 = Sun … 6 = Sat); null = every day.
                    repeat_days: booking.repeat_days,
                    quote_id: booking.quote_id,
                    estimate_number: booking.estimate_number,
                    quote_daily_rate: booking.quote_daily_rate,
                    quote_total_amount: booking.total_amount,
                    qty_days: booking.qty_days,
                    registration_fee: booking.registration_fee,
                    auto_complete_when_paid: false
                },
                client_details: {
                    client_profile_id: booking.client_profile_id,
                    client_code: booking.client_code,
                    client_name: booking.client_name,
                    client_address: booking.client_address,
                    client_mobile: booking.client_mobile,
                    client_email: booking.client_email,
                    wallet_balance: parseFloat(booking.wallet_balance || 0)
                },
                patient_details: {
                    patient_id: booking.resolved_patient_id || booking.patient_id,
                    patient_code: booking.patient_code,
                    patient_name: booking.patient_name,
                    patient_age: booking.patient_age,
                    relationship_to_client: booking.relationship_to_client,
                    medical_condition: booking.medical_condition,
                    patient_address: booking.patient_address
                },
                current_staff: booking.staff_profile_id ? {
                    staff_profile_id: booking.staff_profile_id,
                    staff_code: booking.staff_code,
                    staff_name: booking.staff_name,
                    staff_mobile: booking.staff_mobile,
                    staff_email: booking.staff_email,
                    profile_picture_url: booking.profile_picture_url
                } : null,
                payment_summary: {
                    payment_count: paymentHistoryResult.rows.length,
                    // Money actually received from the client (bank/cash/cheque) vs wallet
                    // balance auto-applied to invoices. The history table lists these apart.
                    last_payment_at: paymentHistoryResult.rows
                        .filter(r => r.status === 'VERIFIED' && r.payment_method !== 'WALLET')
                        .map(r => r.payment_date).sort((x, y) => new Date(y) - new Date(x))[0] || null,
                    payments_received_total: paymentHistoryResult.rows
                        .filter(r => r.status === 'VERIFIED' && r.payment_method !== 'WALLET')
                        .reduce((t, r) => t + parseFloat(r.amount_received || 0), 0),
                    wallet_applied_total: paymentHistoryResult.rows
                        .filter(r => r.status === 'VERIFIED' && r.payment_method === 'WALLET')
                        .reduce((t, r) => t + parseFloat(r.amount_received || 0), 0),
                    total_paid: walletAvailable,
                    // What the booking's own ledger has settled (same rule/source as
                    // invoice_summary.total_invoiced). total_paid above is wallet money
                    // still available, so it must not be netted against total_invoiced.
                    ledger_total_paid: verifiedPaid,
                    remaining_amount: Math.max((totalAmount - registrationFeeAmount) - walletAvailable, 0),
                    // Same figure as total_paid — kept as a separate, explicitly-named
                    // field for BookingDetailPageV2's shiftBank/days-covered math to
                    // read from, so that intent stays clear even if total_paid's
                    // definition changes again later.
                    funded_for_service: walletAvailable,
                    // Reserved specifically for this booking, and therefore the amount
                    // the admin is asked to settle if it ends early.
                    wallet_earmarked: earmarkedForThis,
                    // The rest of the client's wallet that no booking has claimed —
                    // this booking may draw on it, but so may any of their others.
                    wallet_unearmarked: unearmarked
                },
                invoice_summary: {
                    invoice_count: parseInt(invoiceSummaryResult.rows[0]?.invoice_count || 0, 10),
                    total_invoiced: totalInvoiced,
                    remaining_to_invoice: remainingToInvoice,
                    overdue_amount: overdueAmount,
                    days_remaining: daysRemaining,
                    overdue_days: overdueDays,
                    last_invoice_at: invoiceSummaryResult.rows[0]?.last_invoice_at || null
                },
                payment_history: paymentHistoryResult.rows,
                staff_assignment_history: allocationHistory.assignments,
                staff_change_log: allocationHistory.change_log,
                swap_history: swapHistoryResult.rows,
                termination_requests: terminationHistoryResult.rows,
                hospitalization_periods: hospitalizationHistoryResult.rows
            }
        });
    } catch (error) {
        console.error('Admin booking detail error:', error);
        res.status(500).json({
            status: 'error',
            message: 'Failed to fetch admin booking details'
        });
    }
};

/**
 * @route   GET /api/bookings/:booking_id/termination-requests
 * @desc    Get all termination requests for a booking
 * @access  Private (SUPER_ADMIN, ADMIN, COORDINATOR, ACCOUNTS)
 */
exports.getBookingTerminationRequests = async (req, res) => {
    const { booking_id } = req.params;

    try {
        const result = await db.query(
            `SELECT
                termination_id,
                termination_code,
                requested_by,
                urgency,
                requested_end_date,
                end_date,
                reason,
                status,
                created_at
             FROM service_terminations
             WHERE booking_id = $1
             ORDER BY created_at DESC`,
            [booking_id]
        );

        res.status(200).json({
            status: 'success',
            count: result.rowCount,
            data: result.rows
        });
    } catch (error) {
        console.error('Booking termination history error:', error);
        res.status(500).json({
            status: 'error',
            message: 'Failed to fetch booking termination history'
        });
    }
};

/**
 * @route   GET /api/bookings/:booking_id/invoice-breakdown
 * @desc    Get daily invoicing vs payment breakdown for a booking
 * @access  Private (SUPER_ADMIN, ADMIN, COORDINATOR, ACCOUNTS)
 */
exports.getBookingInvoiceBreakdown = async (req, res) => {
    const { booking_id } = req.params;

    try {
        const bookingResult = await db.query(
            `SELECT
                b.booking_id,
                b.booking_code,
                b.status,
                b.client_id,
                b.assigned_staff_id,
                b.start_date,
                b.scheduled_end_time,
                b.actual_end_time,
                b.daily_rate,
                b.amount_paid,
                b.amount_quotated,
                NULLIF(CONCAT_WS(' ', NULLIF(c.honorific, ''), c.full_name), '') AS client_name,
                c.wallet_balance,
                q.quote_id,
                q.total_amount,
                q.daily_rate as quote_daily_rate,
                q.qty_days
             FROM bookings b
             LEFT JOIN service_requests sr ON b.request_id = sr.request_id
             LEFT JOIN quotations q ON sr.active_quote_id = q.quote_id
             LEFT JOIN client_profiles c ON b.client_id = c.client_profile_id
             WHERE b.booking_id = $1`,
            [booking_id]
        );

        if (bookingResult.rows.length === 0) {
            return res.status(404).json({
                status: 'error',
                message: 'Booking not found'
            });
        }

        const booking = bookingResult.rows[0];
        const rate = parseFloat(booking.daily_rate) || parseFloat(booking.quote_daily_rate) || 0;

        const [financialTotalsResult, recentPaymentResult, recentInvoiceResult] = await Promise.all([
            getBookingFinancialTotals(db, booking_id),
            booking.quote_id
                ? db.query(
                    `SELECT payment_id, amount_received, payment_method, payment_date, status, verified_at
                     FROM payment_tracking
                     WHERE quote_id = $1
                     ORDER BY payment_date DESC
                     LIMIT 5`,
                    [booking.quote_id]
                )
                : Promise.resolve({ rows: [] }),
            db.query(
                `SELECT transaction_id, amount, notes, created_at
                 FROM transactions
                 WHERE booking_id = $1
                   AND transaction_type = 'DEBIT'
                 ORDER BY created_at DESC
                 LIMIT 5`,
                [booking_id]
            )
        ]);

        const totalPaid = parseFloat(financialTotalsResult.total_paid || 0);
        const totalInvoiced = parseFloat(financialTotalsResult.total_invoiced || 0);
        // Same wallet-pool "paid" figure as getAdminBookingDetail — see its
        // comment for why this is the client's wallet balance directly.
        const walletAvailable = parseFloat(booking.wallet_balance || 0);
        const remainingBalance = totalPaid - totalInvoiced;
        const overdueAmount = totalPaid > totalInvoiced ? 0 : totalInvoiced - totalPaid;
        const remainingDays = rate > 0 ? walletAvailable / rate : null;
        const overdueDays = rate > 0 ? Math.max(Math.ceil(overdueAmount / rate), 0) : null;

        res.status(200).json({
            status: 'success',
            data: {
                booking_id: booking.booking_id,
                booking_code: booking.booking_code,
                booking_status: booking.status,
                client_id: booking.client_id,
                client_name: booking.client_name,
                quote_id: booking.quote_id,
                quote_daily_rate: rate,
                quote_total_amount: parseFloat(booking.total_amount || 0),
                payment_summary: {
                    payment_count: recentPaymentResult.rows.length,
                    total_paid: walletAvailable,
                    funded_for_service: walletAvailable,
                    last_payment_at: recentPaymentResult.rows[0]?.payment_date || null
                },
                invoice_summary: {
                    invoice_count: recentInvoiceResult.rows.length,
                    total_invoiced: totalInvoiced,
                    last_invoice_at: recentInvoiceResult.rows[0]?.created_at || null,
                    remaining_to_invoice: Math.max(remainingBalance, 0),
                    overdue_amount: overdueAmount,
                    remaining_days: remainingDays,
                    overdue_days: overdueDays
                },
                recent_payments: recentPaymentResult.rows,
                recent_invoices: recentInvoiceResult.rows
            }
        });
    } catch (error) {
        console.error('Booking invoice breakdown error:', error);
        res.status(500).json({
            status: 'error',
            message: 'Failed to fetch booking invoice breakdown'
        });
    }
};

/**
 * @route   GET /api/bookings/:booking_id/staff-allocation-history
 * @desc    Get staff assignment and allocation history for a booking
 * @access  Private (SUPER_ADMIN, ADMIN, COORDINATOR, ACCOUNTS)
 */
exports.getBookingStaffAllocationHistory = async (req, res) => {
    const { booking_id } = req.params;

    try {
        const result = await db.query(
            `SELECT
                bsa.assignment_id,
                bsa.booking_id,
                bsa.staff_profile_id,
                bsa.daily_rate,
                bsa.service_start_date,
                bsa.service_end_date,
                bsa.amount_allocated,
                bsa.status,
                bsa.notes,
                sp.full_name as staff_name,
                sp.designation,
                sp.current_status,
                COALESCE(salary_totals.total_salary_paid, 0) as total_salary_paid
             FROM booking_staff_assignments bsa
             JOIN staff_profiles sp ON bsa.staff_profile_id = sp.staff_profile_id
             LEFT JOIN (
                 SELECT assignment_id, SUM(signed_amount) AS total_salary_paid
                 FROM staff_salary_ledger
                 WHERE booking_id = $1 AND status::text = 'COMPLETED'
                 GROUP BY assignment_id
             ) salary_totals ON salary_totals.assignment_id = bsa.assignment_id
             WHERE bsa.booking_id = $1
             ORDER BY bsa.service_start_date ASC`,
            [booking_id]
        );

        const totalAllocated = result.rows.reduce((sum, row) => sum + parseFloat(row.amount_allocated || 0), 0);
        const totalSalaryPaid = result.rows.reduce((sum, row) => sum + parseFloat(row.total_salary_paid || 0), 0);

        res.status(200).json({
            status: 'success',
            booking_id,
            summary: {
                assignment_count: result.rowCount,
                total_allocated: totalAllocated,
                total_salary_paid: totalSalaryPaid
            },
            data: result.rows
        });
    } catch (error) {
        console.error('Booking staff allocation history error:', error);
        res.status(500).json({
            status: 'error',
            message: 'Failed to fetch booking staff allocation history'
        });
    }
};

/**
 * @route   GET /api/bookings/:booking_id/daily-invoices
 * @desc    List booking_daily_invoices rows for a booking (manual confirmation history)
 * @access  Private (SUPER_ADMIN, COORDINATOR, ACCOUNTS)
 */
exports.getBookingDailyInvoices = async (req, res) => {
    const { booking_id } = req.params;

    try {
        const result = await db.query(
            `SELECT
                bdi.daily_invoice_id, bdi.booking_id, bdi.service_date::text as service_date, bdi.entry_mode,
                bdi.status, bdi.amount, bdi.transaction_id, bdi.decided_by_user_id, bdi.decided_by_name, bdi.decided_at,
                bdi.notes, bdi.created_at, bdi.updated_at, bdi.shift_slot_id, bdi.assignment_id, bdi.reschedule_id, bdi.is_additional,
                bdi.revoke_reason, bdi.revoked_by_name, bdi.revoked_at, bdi.settlement_action,
                bdi.corrected_at,
                ${dayCorrectionColumns('corr')},
                ss.shift_number, ss.label as shift_label,
                sp.full_name as assignment_staff_name
             FROM booking_daily_invoices bdi
             LEFT JOIN booking_shift_slots ss ON bdi.shift_slot_id = ss.shift_slot_id
             LEFT JOIN booking_staff_assignments bsa ON bdi.assignment_id = bsa.assignment_id
             LEFT JOIN staff_profiles sp ON bsa.staff_profile_id = sp.staff_profile_id
             ${dayCorrectionJoin('bdi.daily_invoice_id', 'daily_invoice_id', 'corr')}
             WHERE bdi.booking_id = $1
             ORDER BY bdi.service_date DESC`,
            [booking_id]
        );

        res.status(200).json({ status: 'success', data: result.rows });
    } catch (error) {
        console.error('Get booking daily invoices error:', error);
        res.status(500).json({ status: 'error', message: 'Failed to fetch daily invoices' });
    }
};

/**
 * @route   POST /api/bookings/:booking_id/daily-invoices
 * @desc    Admin decision on whether to invoice the client for a given day.
 *          Always a manual judgement call for SHIFT_BASED/VISITING bookings,
 *          and for LIVE_IN bookings that have opted into invoicing_mode = 'MANUAL'.
 * @access  Private (SUPER_ADMIN, COORDINATOR, ACCOUNTS)
 * @body    service_date, approve (boolean), amount (optional, defaults to booking.daily_rate)
 */
/**
 * Core validation + upsert for deciding a day's/shift's client invoice. MUST be
 * called within an open transaction on `client` (locks the invoice row FOR
 * UPDATE and, on approve, calls createServiceInvoice) — shared by the
 * single-shot `confirmDailyInvoice` endpoint and the day-draft confirm flow.
 * Throws an Error with `.statusCode` set on validation failure/conflict.
 */
async function applyInvoiceDecision(client, { booking_id, service_date, approve, amount, shift_slot_id, assignment_id, reschedule_id, deciderUserId, deciderName }) {
    if (!service_date || typeof approve !== 'boolean') {
        const err = new Error('service_date and approve (boolean) are required');
        err.statusCode = 400;
        throw err;
    }
    if (shift_slot_id && assignment_id) {
        const err = new Error('shift_slot_id and assignment_id cannot both be set — a day is split by shift or by staff member, not both');
        err.statusCode = 400;
        throw err;
    }

    const bookingRes = await client.query(
        `SELECT booking_id, client_id, daily_rate, shift_rate, service_model FROM bookings WHERE booking_id = $1`,
        [booking_id]
    );

    if (bookingRes.rows.length === 0) {
        const err = new Error('Booking not found');
        err.statusCode = 404;
        throw err;
    }

    const booking = bookingRes.rows[0];

    if (booking.service_model === 'SHIFT_BASED' && !shift_slot_id) {
        const err = new Error('shift_slot_id is required for SHIFT_BASED bookings');
        err.statusCode = 400;
        throw err;
    }
    if (booking.service_model !== 'SHIFT_BASED' && shift_slot_id) {
        const err = new Error('shift_slot_id must not be provided for this booking type');
        err.statusCode = 400;
        throw err;
    }
    if (assignment_id && booking.service_model === 'SHIFT_BASED') {
        const err = new Error('Invoicing an individual staff member\'s portion of the day does not apply to SHIFT_BASED bookings — use shift_slot_id instead');
        err.statusCode = 400;
        throw err;
    }

    if (assignment_id) {
        const assignmentCheck = await client.query(
            `SELECT 1 FROM booking_staff_assignments WHERE assignment_id = $1 AND booking_id = $2`,
            [assignment_id, booking_id]
        );
        if (assignmentCheck.rows.length === 0) {
            const err = new Error('Assignment not found for this booking');
            err.statusCode = 404;
            throw err;
        }
    }

    if (shift_slot_id) {
        const slotCheck = await client.query(
            `SELECT s.shift_slot_id FROM booking_shift_slots s
             JOIN booking_shift_patterns p ON s.pattern_id = p.pattern_id
             WHERE s.shift_slot_id = $1 AND p.booking_id = $2`,
            [shift_slot_id, booking_id]
        );
        if (slotCheck.rows.length === 0) {
            const err = new Error('Shift slot not found for this booking');
            err.statusCode = 404;
            throw err;
        }
    }

    if (reschedule_id) {
        const rescheduleCheck = await client.query(
            `SELECT reschedule_id FROM shift_reschedules WHERE reschedule_id = $1 AND booking_id = $2 AND status = 'ACTIVE'`,
            [reschedule_id, booking_id]
        );
        if (rescheduleCheck.rows.length === 0) {
            const err = new Error('Reschedule not found for this booking');
            err.statusCode = 404;
            throw err;
        }
    }

    // Days left on shifts by a Shift-based to Live-in conversion are already billed.
    if (approve && booking.service_model !== 'SHIFT_BASED' && !reschedule_id) {
        const byShift = await client.query(
            `SELECT 1 FROM booking_daily_invoices
             WHERE booking_id = $1 AND service_date = $2 AND shift_slot_id IS NOT NULL AND status = 'INVOICED' LIMIT 1`,
            [booking_id, service_date]
        );
        if (byShift.rows.length > 0) {
            const err = new Error('This day was already invoiced by shift, before the booking became Live-in.');
            err.statusCode = 409;
            throw err;
        }
    }

    const existing = reschedule_id
        ? await client.query(
            `SELECT * FROM booking_daily_invoices WHERE reschedule_id = $1 FOR UPDATE`,
            [reschedule_id]
        )
        : shift_slot_id
            ? await client.query(
                `SELECT * FROM booking_daily_invoices WHERE booking_id = $1 AND service_date = $2 AND shift_slot_id = $3 AND reschedule_id IS NULL FOR UPDATE`,
                [booking_id, service_date, shift_slot_id]
            )
            : assignment_id
                ? await client.query(
                    `SELECT * FROM booking_daily_invoices WHERE booking_id = $1 AND service_date = $2 AND assignment_id = $3 FOR UPDATE`,
                    [booking_id, service_date, assignment_id]
                )
                : await client.query(
                    `SELECT * FROM booking_daily_invoices WHERE booking_id = $1 AND service_date = $2 AND shift_slot_id IS NULL AND assignment_id IS NULL AND reschedule_id IS NULL FOR UPDATE`,
                    [booking_id, service_date]
                );

    if (existing.rows.length > 0 && existing.rows[0].status !== 'PENDING') {
        const err = new Error('This day has already been decided');
        err.statusCode = 409;
        throw err;
    }

    // A LIVE_IN/VISITING day can be billed EITHER as one day-level invoice (nightly cron,
    // or a whole-day manual confirm) OR split per staff assignment — never both, or the
    // client is charged twice for the same day (e.g. the cron pre-bills tomorrow, then a
    // same-day swap lets the admin invoice each staff member again). The per-slot and
    // per-reschedule rows are separate billing units and are excluded here.
    if (!shift_slot_id && !reschedule_id) {
        const settled = await client.query(
            `SELECT assignment_id, amount, entry_mode FROM booking_daily_invoices
             WHERE booking_id = $1 AND service_date = $2
               AND shift_slot_id IS NULL AND reschedule_id IS NULL
               AND status = 'INVOICED'
               AND (($3::uuid IS NOT NULL AND assignment_id IS NULL)
                 OR ($3::uuid IS NULL AND assignment_id IS NOT NULL))
             LIMIT 1`,
            [booking_id, service_date, assignment_id || null]
        );
        if (settled.rows.length > 0) {
            const row = settled.rows[0];
            const amt = Number(row.amount || 0).toLocaleString();
            const err = new Error(
                assignment_id
                    ? `${service_date} is already invoiced as a whole day (Rs.${amt}${row.entry_mode === 'AUTO' ? ', billed automatically' : ''}). ` +
                      `It can't also be invoiced per staff member — use "Correct" to change the amount, or revoke the day's invoice first to re-split it.`
                    : `${service_date} has already been invoiced per staff member. It can't also be invoiced as a whole day — ` +
                      `correct the individual staff invoices, or revoke them first.`
            );
            err.statusCode = 409;
            throw err;
        }
    }

    // The nightly cron (and the backfill script) seed one day-level PENDING row with no
    // assignment. Deciding that day for a specific staff assignment must settle that
    // seed, not add a second row next to it — otherwise the seed stays PENDING forever
    // and a later confirm of it would charge the client twice for the same day.
    let pendingSeed = null;
    if (assignment_id && !shift_slot_id && !reschedule_id && existing.rows.length === 0) {
        const seedRes = await client.query(
            `SELECT daily_invoice_id FROM booking_daily_invoices
             WHERE booking_id = $1 AND service_date = $2 AND status = 'PENDING'
               AND shift_slot_id IS NULL AND assignment_id IS NULL AND reschedule_id IS NULL
             FOR UPDATE`,
            [booking_id, service_date]
        );
        pendingSeed = seedRes.rows[0] || null;
    }

    let transactionId = null;
    let finalAmount = null;

    if (approve) {
        if (amount !== undefined && amount !== null && amount !== '') {
            finalAmount = parseFloat(amount);
        } else if (shift_slot_id) {
            finalAmount = calculateShiftSlotCharge(booking).amount;
        } else if (assignment_id) {
            // No sensible default exists for one staff member's share of the day —
            // the whole point of splitting it is that the admin decides the split.
            const err = new Error('amount is required when invoicing an individual staff member\'s portion of the day');
            err.statusCode = 400;
            throw err;
        } else {
            finalAmount = parseFloat(booking.daily_rate);
        }

        if (Number.isNaN(finalAmount) || finalAmount <= 0) {
            const err = new Error('amount must be a positive number');
            err.statusCode = 400;
            throw err;
        }

        transactionId = await createServiceInvoice(client, {
            booking_id,
            client_id: booking.client_id,
            amount: finalAmount,
            notes: `Manually confirmed ${shift_slot_id ? 'shift' : assignment_id ? "staff member's" : 'daily'} charge for ${service_date}`
        });

        // Draw as much of this charge as the client's wallet currently holds —
        // whatever's short simply leaves the booking OVERDUE below, rather than
        // being pre-funded ahead of time.
        await drawWalletForBooking(client, {
            booking_id,
            client_id: booking.client_id,
            maxAmount: finalAmount,
            verified_by: deciderUserId || null,
        });

        await checkAndFlagBookingOverdue(client, booking_id);
    }

    const result = reschedule_id
        ? await client.query(
            `INSERT INTO booking_daily_invoices (
                booking_id, service_date, entry_mode, status, amount, transaction_id,
                decided_by_user_id, decided_by_name, decided_at, shift_slot_id, reschedule_id
            ) VALUES ($1, $2, 'MANUAL', $3, $4, $5, $6, $7, NOW(), $8, $9)
            ON CONFLICT (reschedule_id) WHERE reschedule_id IS NOT NULL
            DO UPDATE SET status = EXCLUDED.status,
                          amount = EXCLUDED.amount,
                          transaction_id = EXCLUDED.transaction_id,
                          decided_by_user_id = EXCLUDED.decided_by_user_id,
                          decided_by_name = EXCLUDED.decided_by_name,
                          decided_at = NOW(),
                          updated_at = NOW()
            RETURNING *`,
            [booking_id, service_date, approve ? 'INVOICED' : 'SKIPPED', finalAmount, transactionId, deciderUserId || null, deciderName, shift_slot_id, reschedule_id]
        )
        : shift_slot_id
            ? await client.query(
                `INSERT INTO booking_daily_invoices (
                    booking_id, service_date, entry_mode, status, amount, transaction_id,
                    decided_by_user_id, decided_by_name, decided_at, shift_slot_id
                ) VALUES ($1, $2, 'MANUAL', $3, $4, $5, $6, $7, NOW(), $8)
                ON CONFLICT (booking_id, service_date, shift_slot_id) WHERE shift_slot_id IS NOT NULL AND reschedule_id IS NULL
                DO UPDATE SET status = EXCLUDED.status,
                              amount = EXCLUDED.amount,
                              transaction_id = EXCLUDED.transaction_id,
                              decided_by_user_id = EXCLUDED.decided_by_user_id,
                              decided_by_name = EXCLUDED.decided_by_name,
                              decided_at = NOW(),
                              updated_at = NOW()
                RETURNING *`,
                [booking_id, service_date, approve ? 'INVOICED' : 'SKIPPED', finalAmount, transactionId, deciderUserId || null, deciderName, shift_slot_id]
            )
            : assignment_id && pendingSeed
                ? await client.query(
                    `UPDATE booking_daily_invoices
                     SET assignment_id = $1, status = $2, amount = $3, transaction_id = $4,
                         decided_by_user_id = $5, decided_by_name = $6, decided_at = NOW(), updated_at = NOW()
                     WHERE daily_invoice_id = $7
                     RETURNING *`,
                    [assignment_id, approve ? 'INVOICED' : 'SKIPPED', finalAmount, transactionId, deciderUserId || null, deciderName, pendingSeed.daily_invoice_id]
                )
            : assignment_id
                ? await client.query(
                    `INSERT INTO booking_daily_invoices (
                        booking_id, service_date, entry_mode, status, amount, transaction_id,
                        decided_by_user_id, decided_by_name, decided_at, assignment_id
                    ) VALUES ($1, $2, 'MANUAL', $3, $4, $5, $6, $7, NOW(), $8)
                    ON CONFLICT (booking_id, service_date, assignment_id) WHERE assignment_id IS NOT NULL
                    DO UPDATE SET status = EXCLUDED.status,
                                  amount = EXCLUDED.amount,
                                  transaction_id = EXCLUDED.transaction_id,
                                  decided_by_user_id = EXCLUDED.decided_by_user_id,
                                  decided_by_name = EXCLUDED.decided_by_name,
                                  decided_at = NOW(),
                                  updated_at = NOW()
                    RETURNING *`,
                    [booking_id, service_date, approve ? 'INVOICED' : 'SKIPPED', finalAmount, transactionId, deciderUserId || null, deciderName, assignment_id]
                )
                : await client.query(
                    `INSERT INTO booking_daily_invoices (
                        booking_id, service_date, entry_mode, status, amount, transaction_id,
                        decided_by_user_id, decided_by_name, decided_at
                    ) VALUES ($1, $2, 'MANUAL', $3, $4, $5, $6, $7, NOW())
                    ON CONFLICT (booking_id, service_date) WHERE shift_slot_id IS NULL AND assignment_id IS NULL
                    DO UPDATE SET status = EXCLUDED.status,
                                  amount = EXCLUDED.amount,
                                  transaction_id = EXCLUDED.transaction_id,
                                  decided_by_user_id = EXCLUDED.decided_by_user_id,
                                  decided_by_name = EXCLUDED.decided_by_name,
                                  decided_at = NOW(),
                                  updated_at = NOW()
                    RETURNING *`,
                    [booking_id, service_date, approve ? 'INVOICED' : 'SKIPPED', finalAmount, transactionId, deciderUserId || null, deciderName]
                );

    // Pin down which payments settle which day (the draw above may already have paid it).
    if (approve) await reconcileBookingDays(client, booking_id);

    return { invoice: result.rows[0], finalAmount };
}

exports.confirmDailyInvoice = async (req, res) => {
    const { booking_id } = req.params;
    const { service_date, approve, amount, shift_slot_id, assignment_id, reschedule_id } = req.body;

    const client = await db.pool.connect();

    try {
        await client.query('BEGIN');

        const decidedByName = await getActorName(req.user?.user_id);
        const { invoice, finalAmount } = await applyInvoiceDecision(client, {
            booking_id, service_date, approve, amount, shift_slot_id, assignment_id, reschedule_id,
            deciderUserId: req.user?.user_id, deciderName: decidedByName
        });

        // A VISITING booking's one-time visit may now be fully decided (salary + invoice)
        // — auto-complete it rather than leaving it ACTIVE for a manual close-out.
        await maybeAutoCompleteVisitingBooking(client, booking_id);

        await client.query('COMMIT');

        const isShift = Boolean(shift_slot_id);
        logActivity({
            actorUserId: req.user?.user_id,
            actorRole: req.user?.role,
            actionType: approve
                ? (isShift ? 'SHIFT_INVOICE_CONFIRMED' : 'DAILY_INVOICE_CONFIRMED')
                : (isShift ? 'SHIFT_INVOICE_SKIPPED' : 'DAILY_INVOICE_SKIPPED'),
            entityType: 'BOOKING',
            entityId: String(booking_id),
            details: { service_date, amount: finalAmount, shift_slot_id: shift_slot_id || null },
        }).catch(err => console.error('Activity log failed:', err));

        res.status(200).json({ status: 'success', data: invoice });
    } catch (error) {
        await client.query('ROLLBACK');
        if (error.statusCode) {
            return res.status(error.statusCode).json({ status: 'error', message: error.message });
        }
        console.error('Confirm daily invoice error:', error);
        res.status(500).json({ status: 'error', message: 'Failed to confirm daily invoice decision' });
    } finally {
        client.release();
    }
};

/**
 * @route   GET /api/bookings/:booking_id/shift-schedule?from&to
 * @desc    Derives every shift occurrence for a SHIFT_BASED booking across a date
 *          range from the active pattern (× calendar dates), overlaid with any
 *          reschedules (moved-away origins hidden, makeup occurrences added) and
 *          merged with attendance/invoice status. Replaces the old cron-seeded
 *          PENDING queue — nothing is pre-created, this is the live source of truth
 *          for both the admin confirm/waive/reschedule UI and the care calendars.
 * @access  Private (SUPER_ADMIN, COORDINATOR, ACCOUNTS)
 */
exports.getShiftSchedule = async (req, res) => {
    const { booking_id } = req.params;
    const { from, to } = req.query;

    if (!from || !to) {
        return res.status(400).json({ status: 'error', message: 'from and to query params are required (YYYY-MM-DD)' });
    }

    try {
        const bookingRes = await db.query(
            `SELECT booking_id, service_model, shift_rate FROM bookings WHERE booking_id = $1`,
            [booking_id]
        );
        if (bookingRes.rows.length === 0) {
            return res.status(404).json({ status: 'error', message: 'Booking not found' });
        }
        const booking = bookingRes.rows[0];
        if (booking.service_model !== 'SHIFT_BASED') {
            return res.status(400).json({ status: 'error', message: 'shift-schedule is only available for SHIFT_BASED bookings' });
        }

        const patternsRes = await db.query(
            `SELECT p.pattern_id, p.effective_from_date::text, p.effective_to_date::text,
                    s.shift_slot_id, s.shift_number, s.start_time, s.duration_hours, s.label, s.repeat_days
             FROM booking_shift_patterns p
             JOIN booking_shift_slots s ON s.pattern_id = p.pattern_id
             WHERE p.booking_id = $1 AND p.status IN ('ACTIVE', 'SUPERSEDED')
             ORDER BY p.effective_from_date ASC, s.shift_number ASC`,
            [booking_id]
        );

        const assignmentsRes = await db.query(
            `SELECT bsa.assignment_id, bsa.shift_slot_id, bsa.staff_profile_id, bsa.status,
                    bsa.service_start_date::text, bsa.service_end_date::text, bsa.reschedule_id,
                    sp.full_name as staff_name
             FROM booking_staff_assignments bsa
             JOIN staff_profiles sp ON sp.staff_profile_id = bsa.staff_profile_id
             WHERE bsa.booking_id = $1`,
            [booking_id]
        );

        const reschedulesRes = await db.query(
            `SELECT r.*, sp.full_name as makeup_staff_name
             FROM shift_reschedules r
             LEFT JOIN booking_staff_assignments bsa ON bsa.assignment_id = r.assignment_id
             LEFT JOIN staff_profiles sp ON sp.staff_profile_id = bsa.staff_profile_id
             WHERE r.booking_id = $1 AND r.status = 'ACTIVE'
               AND (r.original_date BETWEEN $2 AND $3 OR r.new_date BETWEEN $2 AND $3)`,
            [booking_id, from, to]
        );

        const attendanceRes = await db.query(
            `SELECT attendance_id, assignment_id, shift_slot_id, service_date::text, salary_status,
                    salary_amount, hours_served, decided_by_name, reschedule_id
             FROM staff_daily_attendance
             WHERE booking_id = $1 AND service_date BETWEEN $2 AND $3`,
            [booking_id, from, to]
        );

        const invoicesRes = await db.query(
            `SELECT daily_invoice_id, shift_slot_id, service_date::text, status, amount,
                    decided_by_name, reschedule_id
             FROM booking_daily_invoices
             WHERE booking_id = $1 AND service_date BETWEEN $2 AND $3`,
            [booking_id, from, to]
        );

        const movedOrigins = new Set(
            reschedulesRes.rows.map((r) => `${r.shift_slot_id}__${r.original_date}`)
        );

        const standingAssignmentBySlot = new Map();
        assignmentsRes.rows.forEach((a) => {
            if (a.status === 'ACTIVE' && !a.reschedule_id) standingAssignmentBySlot.set(a.shift_slot_id, a);
        });
        const assignmentById = new Map(assignmentsRes.rows.map((a) => [a.assignment_id, a]));
        const attendanceByAssignmentSlotDate = new Map();
        const attendanceByReschedule = new Map();
        attendanceRes.rows.forEach((r) => {
            if (r.reschedule_id) attendanceByReschedule.set(r.reschedule_id, r);
            else attendanceByAssignmentSlotDate.set(`${r.assignment_id}__${r.shift_slot_id}__${r.service_date}`, r);
        });
        const invoiceBySlotDate = new Map();
        const invoiceByReschedule = new Map();
        invoicesRes.rows.forEach((r) => {
            if (r.reschedule_id) invoiceByReschedule.set(r.reschedule_id, r);
            else invoiceBySlotDate.set(`${r.shift_slot_id}__${r.service_date}`, r);
        });

        const patternsBySlot = new Map();
        patternsRes.rows.forEach((row) => {
            const arr = patternsBySlot.get(row.shift_slot_id) || [];
            arr.push(row);
            patternsBySlot.set(row.shift_slot_id, arr);
        });

        const occurrences = [];
        const fromD = new Date(`${from}T00:00:00`);
        const toD = new Date(`${to}T00:00:00`);

        for (const [slotId, patternRows] of patternsBySlot.entries()) {
            const slotMeta = patternRows[0];
            for (let d = new Date(fromD); d <= toD; d.setDate(d.getDate() + 1)) {
                const dateStr = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
                const active = patternRows.find((p) =>
                    p.effective_from_date <= dateStr && (!p.effective_to_date || p.effective_to_date >= dateStr)
                );
                if (!active) continue;
                // A shift set to repeat on specific weekdays simply has no occurrence on
                // its off days — nothing to confirm, bill or pay. (Makeup occurrences from
                // reschedules below are explicit dates and can still land on an off day.)
                if (!isServiceDay(slotMeta.repeat_days, dateStr)) continue;
                if (movedOrigins.has(`${slotId}__${dateStr}`)) {
                    occurrences.push({
                        shift_slot_id: slotId, shift_number: slotMeta.shift_number, label: slotMeta.label,
                        start_time: slotMeta.start_time, service_date: dateStr, kind: 'MOVED',
                        staff_name: null, assignment_id: null, attendance: null, invoice: null,
                    });
                    continue;
                }
                const assignment = standingAssignmentBySlot.get(slotId);
                const attendance = assignment
                    ? attendanceByAssignmentSlotDate.get(`${assignment.assignment_id}__${slotId}__${dateStr}`) || null
                    : null;
                const invoice = invoiceBySlotDate.get(`${slotId}__${dateStr}`) || null;
                occurrences.push({
                    shift_slot_id: slotId, shift_number: slotMeta.shift_number, label: slotMeta.label,
                    start_time: slotMeta.start_time, service_date: dateStr, kind: 'NATURAL',
                    staff_name: assignment?.staff_name || null,
                    assignment_id: assignment?.assignment_id || null,
                    attendance, invoice,
                });
            }
        }

        // Makeup occurrences from reschedules landing in range
        reschedulesRes.rows.forEach((r) => {
            if (r.new_date < from || r.new_date > to) return;
            const slotMeta = patternsRes.rows.find((p) => p.shift_slot_id === r.shift_slot_id);
            const assignment = r.assignment_id ? assignmentById.get(r.assignment_id) : standingAssignmentBySlot.get(r.shift_slot_id);
            occurrences.push({
                shift_slot_id: r.shift_slot_id,
                shift_number: slotMeta?.shift_number ?? null,
                label: slotMeta?.label ?? null,
                start_time: r.new_start_time || slotMeta?.start_time || null,
                service_date: r.new_date,
                kind: 'MAKEUP',
                reschedule_id: r.reschedule_id,
                staff_name: r.makeup_staff_name || assignment?.staff_name || null,
                assignment_id: r.assignment_id || assignment?.assignment_id || null,
                attendance: attendanceByReschedule.get(r.reschedule_id) || null,
                invoice: invoiceByReschedule.get(r.reschedule_id) || null,
                original_date: r.original_date,
            });
        });

        occurrences.sort((a, b) => a.service_date.localeCompare(b.service_date) || (a.shift_number || 0) - (b.shift_number || 0));

        res.status(200).json({ status: 'success', data: { shift_rate: parseFloat(booking.shift_rate) || 0, occurrences } });
    } catch (error) {
        console.error('Get shift schedule error:', error);
        res.status(500).json({ status: 'error', message: 'Failed to build shift schedule' });
    }
};

/**
 * @route   POST /api/bookings/:booking_id/shift-occurrences/waive
 * @desc    Waives one shift occurrence — no client charge AND no staff pay for it,
 *          per admin decision (e.g. staff no-show that isn't being made up). Skips
 *          both sides atomically; does not require attendance to have been logged.
 * @access  Private (SUPER_ADMIN, COORDINATOR, ACCOUNTS)
 * @body    service_date, shift_slot_id, assignment_id, reschedule_id (optional), reason (optional)
 */
/**
 * Core validation + upsert for waiving a shift occurrence (skip both the
 * client charge and the staff pay atomically). MUST be called within an open
 * transaction on `client` — shared by the single-shot `waiveShiftOccurrence`
 * endpoint and the day-draft confirm flow.
 */
async function applyWaiveDecision(client, { booking_id, service_date, shift_slot_id, assignment_id, reschedule_id, reason, deciderUserId, deciderName }) {
    if (!service_date || !shift_slot_id || !assignment_id) {
        const err = new Error('service_date, shift_slot_id and assignment_id are required');
        err.statusCode = 400;
        throw err;
    }

    const bookingRes = await client.query(
        `SELECT booking_id, client_id, service_model FROM bookings WHERE booking_id = $1`,
        [booking_id]
    );
    if (bookingRes.rows.length === 0) {
        const err = new Error('Booking not found');
        err.statusCode = 404;
        throw err;
    }
    if (bookingRes.rows[0].service_model !== 'SHIFT_BASED') {
        const err = new Error('Waiving individual shifts only applies to SHIFT_BASED bookings');
        err.statusCode = 400;
        throw err;
    }

    const assignmentRes = await client.query(
        `SELECT staff_profile_id FROM booking_staff_assignments WHERE assignment_id = $1 AND booking_id = $2`,
        [assignment_id, booking_id]
    );
    if (assignmentRes.rows.length === 0) {
        const err = new Error('Assignment not found for this booking');
        err.statusCode = 404;
        throw err;
    }
    const staff_profile_id = assignmentRes.rows[0].staff_profile_id;

    const existingInvoice = reschedule_id
        ? await client.query(`SELECT status FROM booking_daily_invoices WHERE reschedule_id = $1 FOR UPDATE`, [reschedule_id])
        : await client.query(`SELECT status FROM booking_daily_invoices WHERE booking_id = $1 AND service_date = $2 AND shift_slot_id = $3 AND reschedule_id IS NULL FOR UPDATE`, [booking_id, service_date, shift_slot_id]);
    if (existingInvoice.rows.length > 0 && existingInvoice.rows[0].status !== 'PENDING') {
        const err = new Error('This shift has already been decided');
        err.statusCode = 409;
        throw err;
    }

    const notes = reason ? `Shift waived — ${reason}` : 'Shift waived by admin';

    if (reschedule_id) {
        await client.query(
            `INSERT INTO booking_daily_invoices (booking_id, service_date, entry_mode, status, shift_slot_id, reschedule_id, decided_by_user_id, decided_by_name, decided_at, notes)
             VALUES ($1, $2, 'MANUAL', 'SKIPPED', $3, $4, $5, $6, NOW(), $7)
             ON CONFLICT (reschedule_id) WHERE reschedule_id IS NOT NULL
             DO UPDATE SET status = 'SKIPPED', decided_by_user_id = EXCLUDED.decided_by_user_id, decided_by_name = EXCLUDED.decided_by_name, decided_at = NOW(), notes = EXCLUDED.notes, updated_at = NOW()`,
            [booking_id, service_date, shift_slot_id, reschedule_id, deciderUserId || null, deciderName, notes]
        );
        await client.query(
            `INSERT INTO staff_daily_attendance (booking_id, assignment_id, staff_profile_id, service_date, entry_mode, salary_status, shift_slot_id, reschedule_id, decided_by_user_id, decided_by_name, decided_at, notes)
             VALUES ($1, $2, $3, $4, 'MANUAL', 'SKIPPED', $5, $6, $7, $8, NOW(), $9)
             ON CONFLICT (reschedule_id) WHERE reschedule_id IS NOT NULL
             DO UPDATE SET salary_status = 'SKIPPED', decided_by_user_id = EXCLUDED.decided_by_user_id, decided_by_name = EXCLUDED.decided_by_name, decided_at = NOW(), notes = EXCLUDED.notes, updated_at = NOW()`,
            [booking_id, assignment_id, staff_profile_id, service_date, shift_slot_id, reschedule_id, deciderUserId || null, deciderName, notes]
        );
    } else {
        await client.query(
            `INSERT INTO booking_daily_invoices (booking_id, service_date, entry_mode, status, shift_slot_id, decided_by_user_id, decided_by_name, decided_at, notes)
             VALUES ($1, $2, 'MANUAL', 'SKIPPED', $3, $4, $5, NOW(), $6)
             ON CONFLICT (booking_id, service_date, shift_slot_id) WHERE shift_slot_id IS NOT NULL AND reschedule_id IS NULL
             DO UPDATE SET status = 'SKIPPED', decided_by_user_id = EXCLUDED.decided_by_user_id, decided_by_name = EXCLUDED.decided_by_name, decided_at = NOW(), notes = EXCLUDED.notes, updated_at = NOW()`,
            [booking_id, service_date, shift_slot_id, deciderUserId || null, deciderName, notes]
        );
        await client.query(
            `INSERT INTO staff_daily_attendance (booking_id, assignment_id, staff_profile_id, service_date, entry_mode, salary_status, shift_slot_id, decided_by_user_id, decided_by_name, decided_at, notes)
             VALUES ($1, $2, $3, $4, 'MANUAL', 'SKIPPED', $5, $6, $7, NOW(), $8)
             ON CONFLICT (assignment_id, service_date, shift_slot_id) WHERE shift_slot_id IS NOT NULL
             DO UPDATE SET salary_status = 'SKIPPED', decided_by_user_id = EXCLUDED.decided_by_user_id, decided_by_name = EXCLUDED.decided_by_name, decided_at = NOW(), notes = EXCLUDED.notes, updated_at = NOW()`,
            [booking_id, assignment_id, staff_profile_id, service_date, shift_slot_id, deciderUserId || null, deciderName, notes]
        );
    }

    return { notes };
}

exports.waiveShiftOccurrence = async (req, res) => {
    const { booking_id } = req.params;
    const { service_date, shift_slot_id, assignment_id, reschedule_id, reason } = req.body;

    const client = await db.pool.connect();
    try {
        await client.query('BEGIN');

        const decidedByName = await getActorName(req.user?.user_id);
        const { notes } = await applyWaiveDecision(client, {
            booking_id, service_date, shift_slot_id, assignment_id, reschedule_id, reason,
            deciderUserId: req.user?.user_id, deciderName: decidedByName
        });

        await client.query('COMMIT');

        logActivity({
            actorUserId: req.user?.user_id,
            actorRole: req.user?.role,
            actionType: 'SHIFT_OCCURRENCE_WAIVED',
            entityType: 'BOOKING',
            entityId: String(booking_id),
            details: { service_date, shift_slot_id, assignment_id, notes },
        }).catch(err => console.error('Activity log failed:', err));

        res.status(200).json({ status: 'success', message: 'Shift waived — no charge and no pay recorded' });
    } catch (error) {
        await client.query('ROLLBACK');
        if (error.statusCode) {
            return res.status(error.statusCode).json({ status: 'error', message: error.message });
        }
        console.error('Waive shift occurrence error:', error);
        res.status(500).json({ status: 'error', message: 'Failed to waive shift' });
    } finally {
        client.release();
    }
};

/**
 * @route   POST /api/bookings/:booking_id/shift-occurrences/reschedule
 * @desc    Moves a missed/upcoming shift occurrence to a different date (any date
 *          within the same booking — doesn't have to fall within the paid plan;
 *          defaults to just after the booking's scheduled end in the frontend).
 *          Staff can optionally change for the makeup occurrence; if unchanged,
 *          the slot's standing assignment covers it.
 * @access  Private (SUPER_ADMIN, COORDINATOR, ACCOUNTS)
 * @body    shift_slot_id, original_date, new_date, new_start_time (optional),
 *          new_staff_profile_id (optional), reason (optional)
 */
exports.rescheduleShiftOccurrence = async (req, res) => {
    const { booking_id } = req.params;
    const { shift_slot_id, original_date, new_date, new_start_time, new_staff_profile_id, reason } = req.body;

    if (!shift_slot_id || !original_date || !new_date) {
        return res.status(400).json({ status: 'error', message: 'shift_slot_id, original_date and new_date are required' });
    }

    const client = await db.pool.connect();
    try {
        await client.query('BEGIN');

        const bookingRes = await client.query(
            `SELECT booking_id, service_model FROM bookings WHERE booking_id = $1`,
            [booking_id]
        );
        if (bookingRes.rows.length === 0) {
            await client.query('ROLLBACK');
            return res.status(404).json({ status: 'error', message: 'Booking not found' });
        }
        if (bookingRes.rows[0].service_model !== 'SHIFT_BASED') {
            await client.query('ROLLBACK');
            return res.status(400).json({ status: 'error', message: 'Rescheduling only applies to SHIFT_BASED bookings' });
        }

        const slotCheck = await client.query(
            `SELECT s.shift_slot_id FROM booking_shift_slots s
             JOIN booking_shift_patterns p ON s.pattern_id = p.pattern_id
             WHERE s.shift_slot_id = $1 AND p.booking_id = $2`,
            [shift_slot_id, booking_id]
        );
        if (slotCheck.rows.length === 0) {
            await client.query('ROLLBACK');
            return res.status(404).json({ status: 'error', message: 'Shift slot not found for this booking' });
        }

        const dupeCheck = await client.query(
            `SELECT reschedule_id FROM shift_reschedules WHERE booking_id = $1 AND shift_slot_id = $2 AND original_date = $3 AND status = 'ACTIVE'`,
            [booking_id, shift_slot_id, original_date]
        );
        if (dupeCheck.rows.length > 0) {
            await client.query('ROLLBACK');
            return res.status(409).json({ status: 'error', message: 'This shift has already been rescheduled — cancel that move first' });
        }

        const standingRes = await client.query(
            `SELECT assignment_id, staff_profile_id, daily_rate FROM booking_staff_assignments
             WHERE shift_slot_id = $1 AND status = 'ACTIVE' AND reschedule_id IS NULL`,
            [shift_slot_id]
        );
        const standing = standingRes.rows[0] || null;

        let makeupAssignmentId = standing?.assignment_id || null;

        const rescheduleRes = await client.query(
            `INSERT INTO shift_reschedules (booking_id, shift_slot_id, original_date, new_date, new_start_time, reason, created_by)
             VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
            [booking_id, shift_slot_id, original_date, new_date, new_start_time || null, reason || null, req.user?.user_id || null]
        );
        const reschedule = rescheduleRes.rows[0];

        if (new_staff_profile_id && new_staff_profile_id !== standing?.staff_profile_id) {
            const newAssignmentRes = await client.query(
                `INSERT INTO booking_staff_assignments (booking_id, staff_profile_id, shift_slot_id, daily_rate, service_start_date, service_end_date, status, reschedule_id)
                 VALUES ($1, $2, $3, $4, $5, $5, 'ACTIVE', $6) RETURNING assignment_id`,
                [booking_id, new_staff_profile_id, shift_slot_id, standing?.daily_rate || 0, new_date, reschedule.reschedule_id]
            );
            makeupAssignmentId = newAssignmentRes.rows[0].assignment_id;
        }

        await client.query(
            `UPDATE shift_reschedules SET assignment_id = $1 WHERE reschedule_id = $2`,
            [makeupAssignmentId, reschedule.reschedule_id]
        );

        await client.query('COMMIT');

        logActivity({
            actorUserId: req.user?.user_id,
            actorRole: req.user?.role,
            actionType: 'SHIFT_OCCURRENCE_RESCHEDULED',
            entityType: 'BOOKING',
            entityId: String(booking_id),
            details: { shift_slot_id, original_date, new_date, reason: reason || null },
        }).catch(err => console.error('Activity log failed:', err));

        res.status(201).json({
            status: 'success',
            data: { ...reschedule, assignment_id: makeupAssignmentId }
        });
    } catch (error) {
        await client.query('ROLLBACK');
        console.error('Reschedule shift occurrence error:', error);
        res.status(500).json({ status: 'error', message: 'Failed to reschedule shift' });
    } finally {
        client.release();
    }
};

/**
 * @route   POST /api/bookings/:booking_id/shift-occurrences/:reschedule_id/cancel
 * @desc    Cancels a pending reschedule — the original occurrence becomes normal
 *          again (no longer "moved"), and the makeup occurrence disappears. Only
 *          allowed while neither side has been invoiced/paid yet.
 * @access  Private (SUPER_ADMIN, COORDINATOR, ACCOUNTS)
 */
exports.cancelShiftReschedule = async (req, res) => {
    const { booking_id, reschedule_id } = req.params;
    const client = await db.pool.connect();
    try {
        await client.query('BEGIN');

        const rescheduleRes = await client.query(
            `SELECT * FROM shift_reschedules WHERE reschedule_id = $1 AND booking_id = $2 AND status = 'ACTIVE' FOR UPDATE`,
            [reschedule_id, booking_id]
        );
        if (rescheduleRes.rows.length === 0) {
            await client.query('ROLLBACK');
            return res.status(404).json({ status: 'error', message: 'Active reschedule not found' });
        }
        const reschedule = rescheduleRes.rows[0];

        const invDecided = await client.query(
            `SELECT 1 FROM booking_daily_invoices WHERE reschedule_id = $1 AND status != 'PENDING'`,
            [reschedule_id]
        );
        const attDecided = await client.query(
            `SELECT 1 FROM staff_daily_attendance WHERE reschedule_id = $1 AND salary_status != 'PENDING'`,
            [reschedule_id]
        );
        if (invDecided.rows.length > 0 || attDecided.rows.length > 0) {
            await client.query('ROLLBACK');
            return res.status(409).json({ status: 'error', message: 'This makeup shift has already been decided — it cannot be cancelled' });
        }

        await client.query(`DELETE FROM booking_daily_invoices WHERE reschedule_id = $1`, [reschedule_id]);
        await client.query(`DELETE FROM staff_daily_attendance WHERE reschedule_id = $1`, [reschedule_id]);
        await client.query(`UPDATE shift_reschedules SET status = 'CANCELLED' WHERE reschedule_id = $1`, [reschedule_id]);
        if (reschedule.assignment_id) {
            await client.query(
                `UPDATE booking_staff_assignments SET status = 'CANCELLED' WHERE assignment_id = $1 AND reschedule_id = $2`,
                [reschedule.assignment_id, reschedule_id]
            );
        }

        await client.query('COMMIT');

        logActivity({
            actorUserId: req.user?.user_id,
            actorRole: req.user?.role,
            actionType: 'SHIFT_RESCHEDULE_CANCELLED',
            entityType: 'BOOKING',
            entityId: String(booking_id),
            details: { reschedule_id, shift_slot_id: reschedule.shift_slot_id, original_date: reschedule.original_date },
        }).catch(err => console.error('Activity log failed:', err));

        res.status(200).json({ status: 'success', message: 'Reschedule cancelled' });
    } catch (error) {
        await client.query('ROLLBACK');
        console.error('Cancel shift reschedule error:', error);
        res.status(500).json({ status: 'error', message: 'Failed to cancel reschedule' });
    } finally {
        client.release();
    }
};

/**
 * @route   GET /api/bookings/:booking_id/shift-reschedules
 * @desc    All ACTIVE shift reschedules for a booking — lets calendars (CareTimeline,
 *          StaffCareTimeline) mark a moved-away origin date/slot distinctly instead of
 *          rendering it as a normal working day, and show the makeup occurrence on its
 *          new date. Unlike getShiftSchedule (date-range-bounded, derives full occurrence
 *          lists), this is a lightweight lookup covering the whole booking at once.
 * @access  Private (SUPER_ADMIN, COORDINATOR, ACCOUNTS)
 */
exports.getShiftReschedules = async (req, res) => {
    const { booking_id } = req.params;
    try {
        const result = await db.query(
            `SELECT
                r.reschedule_id, r.booking_id, r.shift_slot_id,
                r.original_date::text, r.new_date::text, r.new_start_time::text,
                r.assignment_id, r.reason, r.status,
                ss.shift_number, ss.label as shift_label,
                sp.full_name as makeup_staff_name,
                -- Cancelling a reschedule is only allowed while neither side of
                -- the makeup shift has been decided yet (mirrors cancelShiftReschedule's
                -- own guard) — surfaced here so the UI can disable/hide the action
                -- instead of letting the admin hit the 409.
                COALESCE(bdi.status != 'PENDING', false) OR COALESCE(sda.salary_status != 'PENDING', false) as decided
             FROM shift_reschedules r
             LEFT JOIN booking_shift_slots ss ON ss.shift_slot_id = r.shift_slot_id
             LEFT JOIN booking_staff_assignments bsa ON bsa.assignment_id = r.assignment_id
             LEFT JOIN staff_profiles sp ON sp.staff_profile_id = bsa.staff_profile_id
             LEFT JOIN booking_daily_invoices bdi ON bdi.reschedule_id = r.reschedule_id
             LEFT JOIN staff_daily_attendance sda ON sda.reschedule_id = r.reschedule_id
             WHERE r.booking_id = $1 AND r.status = 'ACTIVE'
             ORDER BY r.original_date ASC`,
            [booking_id]
        );
        res.status(200).json({ status: 'success', data: result.rows });
    } catch (error) {
        console.error('Get shift reschedules error:', error);
        res.status(500).json({ status: 'error', message: 'Failed to fetch shift reschedules' });
    }
};

/**
 * @route   PATCH /api/bookings/:booking_id/invoicing-mode
 * @desc    Toggle a LIVE_IN booking between automatic nightly invoicing and manual
 *          per-day confirmation. Only applicable to LIVE_IN bookings — other service
 *          models are always manual.
 * @access  Private (SUPER_ADMIN, COORDINATOR, ACCOUNTS)
 * @body    invoicing_mode ('AUTO' | 'MANUAL')
 */
exports.updateInvoicingMode = async (req, res) => {
    const { booking_id } = req.params;
    const { invoicing_mode } = req.body;

    if (!['AUTO', 'MANUAL'].includes(invoicing_mode)) {
        return res.status(400).json({ status: 'error', message: "invoicing_mode must be 'AUTO' or 'MANUAL'" });
    }

    try {
        const bookingRes = await db.query(
            `SELECT booking_id, service_model FROM bookings WHERE booking_id = $1`,
            [booking_id]
        );

        if (bookingRes.rows.length === 0) {
            return res.status(404).json({ status: 'error', message: 'Booking not found' });
        }

        if (bookingRes.rows[0].service_model !== 'LIVE_IN') {
            return res.status(400).json({
                status: 'error',
                message: 'Only LIVE_IN bookings support an invoicing mode toggle — other service models are always manual'
            });
        }

        const result = await db.query(
            // An admin's explicit choice wins: clear the remembered pre-swap mode so a later
            // swap completion can't override it (services/invoicingMode.js).
            `UPDATE bookings SET invoicing_mode = $1, invoicing_mode_before_swap = NULL WHERE booking_id = $2 RETURNING booking_id, invoicing_mode`,
            [invoicing_mode, booking_id]
        );

        logActivity({
            actorUserId: req.user?.user_id,
            actorRole: req.user?.role,
            actionType: 'INVOICING_MODE_UPDATED',
            entityType: 'BOOKING',
            entityId: String(booking_id),
            details: { invoicing_mode },
        }).catch(err => console.error('Activity log failed:', err));

        res.status(200).json({ status: 'success', data: result.rows[0] });
    } catch (error) {
        console.error('Update invoicing mode error:', error);
        res.status(500).json({ status: 'error', message: 'Failed to update invoicing mode' });
    }
};

/**
 * @route   PATCH /api/bookings/:booking_id/rates
 * @desc    Update the CLIENT-facing billing rate(s) on a booking — daily_rate
 *          (LIVE_IN/VISITING), shift_rate (SHIFT_BASED), and/or ot_rate. These
 *          feed billingService.js's invoice calculations going forward; they do
 *          NOT touch what any staff member is paid (see booking_staff_assignments.daily_rate,
 *          updated instead via PUT /api/assignments/assignment/:assignment_id).
 * @access  Private (gated by BOOKING_UPDATE_RATE)
 * @body    daily_rate (optional), shift_rate (optional), ot_rate (optional) — at least one required
 */
exports.updateBookingRates = async (req, res) => {
    const { booking_id } = req.params;
    const { daily_rate, shift_rate, ot_rate } = req.body;

    if (daily_rate === undefined && shift_rate === undefined && ot_rate === undefined) {
        return res.status(400).json({ status: 'error', message: 'At least one of daily_rate, shift_rate, or ot_rate is required' });
    }

    for (const [label, value] of [['daily_rate', daily_rate], ['shift_rate', shift_rate], ['ot_rate', ot_rate]]) {
        if (value !== undefined && (Number.isNaN(parseFloat(value)) || parseFloat(value) < 0)) {
            return res.status(400).json({ status: 'error', message: `${label} must be a non-negative number` });
        }
    }

    try {
        const beforeRes = await db.query(
            `SELECT booking_id, daily_rate, shift_rate, ot_rate FROM bookings WHERE booking_id = $1`,
            [booking_id]
        );
        if (beforeRes.rows.length === 0) {
            return res.status(404).json({ status: 'error', message: 'Booking not found' });
        }
        const before = beforeRes.rows[0];

        const fields = [];
        const values = [];
        let p = 1;
        if (daily_rate !== undefined) { fields.push(`daily_rate = $${p}`); values.push(parseFloat(daily_rate)); p++; }
        if (shift_rate !== undefined) { fields.push(`shift_rate = $${p}`); values.push(parseFloat(shift_rate)); p++; }
        if (ot_rate !== undefined) { fields.push(`ot_rate = $${p}`); values.push(parseFloat(ot_rate)); p++; }
        values.push(booking_id);

        const result = await db.query(
            `UPDATE bookings SET ${fields.join(', ')} WHERE booking_id = $${p} RETURNING booking_id, daily_rate, shift_rate, ot_rate`,
            values
        );

        logActivity({
            actorUserId: req.user?.user_id,
            actorRole: req.user?.role,
            actionType: 'BOOKING_RATE_UPDATED',
            entityType: 'BOOKING',
            entityId: String(booking_id),
            details: {
                before: { daily_rate: before.daily_rate, shift_rate: before.shift_rate, ot_rate: before.ot_rate },
                after: result.rows[0],
            },
        }).catch(err => console.error('Activity log failed:', err));

        res.status(200).json({ status: 'success', data: result.rows[0] });
    } catch (error) {
        console.error('Update booking rates error:', error);
        res.status(500).json({ status: 'error', message: 'Failed to update booking rates' });
    }
};

exports.updateHospitalizationStatus = async (req, res) => {
    const { booking_id } = req.params;
    const { is_hospitalized, hospital_name } = req.body;

    if (typeof is_hospitalized !== 'boolean') {
        return res.status(400).json({ status: 'error', message: 'is_hospitalized must be a boolean' });
    }

    const client = await db.pool.connect();
    try {
        await client.query('BEGIN');

        const bookingRes = await client.query(
            `SELECT booking_id FROM bookings WHERE booking_id = $1 FOR UPDATE`,
            [booking_id]
        );

        if (bookingRes.rows.length === 0) {
            await client.query('ROLLBACK');
            return res.status(404).json({ status: 'error', message: 'Booking not found' });
        }

        // hospital_name only means something while is_hospitalized is true — clear it
        // whenever the toggle is switched off so a stale name never lingers.
        const resolvedHospitalName = is_hospitalized ? (hospital_name || null) : null;
        const businessDate = await getBusinessDate(client);

        // Maintain the day-by-day history in booking_hospitalizations so the care
        // timeline can mark exactly which days were hospitalized. The day a period is
        // closed still counts as hospitalized (ended_date is inclusive) — only the
        // following day onward drops the marker.
        const openPeriodRes = await client.query(
            `SELECT hospitalization_id FROM booking_hospitalizations
             WHERE booking_id = $1 AND ended_date IS NULL
             ORDER BY started_date DESC LIMIT 1`,
            [booking_id]
        );
        const openPeriod = openPeriodRes.rows[0] || null;

        if (is_hospitalized) {
            if (openPeriod) {
                await client.query(
                    `UPDATE booking_hospitalizations SET hospital_name = $1 WHERE hospitalization_id = $2`,
                    [resolvedHospitalName, openPeriod.hospitalization_id]
                );
            } else {
                await client.query(
                    `INSERT INTO booking_hospitalizations (booking_id, hospital_name, started_date)
                     VALUES ($1, $2, $3)`,
                    [booking_id, resolvedHospitalName, businessDate]
                );
            }
        } else if (openPeriod) {
            await client.query(
                `UPDATE booking_hospitalizations SET ended_date = $1 WHERE hospitalization_id = $2`,
                [businessDate, openPeriod.hospitalization_id]
            );
        }

        const result = await client.query(
            `UPDATE bookings SET is_hospitalized = $1, hospital_name = $2 WHERE booking_id = $3
             RETURNING booking_id, is_hospitalized, hospital_name`,
            [is_hospitalized, resolvedHospitalName, booking_id]
        );

        await client.query('COMMIT');

        logActivity({
            actorUserId: req.user?.user_id,
            actorRole: req.user?.role,
            actionType: 'HOSPITALIZATION_STATUS_UPDATED',
            entityType: 'BOOKING',
            entityId: String(booking_id),
            details: { is_hospitalized, hospital_name: resolvedHospitalName },
        }).catch(err => console.error('Activity log failed:', err));

        res.status(200).json({ status: 'success', data: result.rows[0] });
    } catch (error) {
        await client.query('ROLLBACK');
        console.error('Update hospitalization status error:', error);
        res.status(500).json({ status: 'error', message: 'Failed to update hospitalization status' });
    } finally {
        client.release();
    }
};

// 3. Retrieve all active bookings (status = 'ACTIVE')
exports.getActiveBookings = async (req, res) => {
    try {
        const result = await db.query(
            'SELECT * FROM bookings WHERE status = $1 ORDER BY created_at DESC',
            ['ACTIVE']
        );

        res.status(200).json({
            status: 'success',
            results: result.rows.length,
            data: result.rows
        });
    } catch (error) {
        console.error(error);
        res.status(500).json({ message: 'Error fetching active bookings' });
    }
};

exports.requestTermination = async (req, res) => {
    const { booking_id } = req.params;
    const { urgency, requested_end_date, reason } = req.body;

    // Validate urgency input
    const validUrgencies = ['TODAY', 'FUTURE', 'IMMEDIATE'];
    if (!validUrgencies.includes(urgency)) {
        return res.status(400).json({ message: "Invalid urgency level. Must be TODAY, FUTURE, or IMMEDIATE." });
    }

    if (urgency === 'FUTURE' && !requested_end_date) {
        return res.status(400).json({ message: "A requested_end_date is required for FUTURE terminations." });
    }

    const client = await db.pool.connect();

    try {
        await client.query('BEGIN');

        // 1. Verify the booking exists and is currently ACTIVE
        const bookingRes = await client.query(
            `SELECT status, client_id FROM bookings WHERE booking_id = $1 FOR UPDATE`,
            [booking_id]
        );

        if (bookingRes.rows.length === 0) {
            await client.query('ROLLBACK');
            return res.status(404).json({ message: "Booking not found." });
        }

        const booking = bookingRes.rows[0];

        if (booking.status !== 'ACTIVE') {
            await client.query('ROLLBACK');
            return res.status(400).json({
                message: `Cannot request termination. Booking is currently in '${booking.status}' status.`
            });
        }

        // 2. Determine the exact requested timestamp
        let targetEndDate;
        if (urgency === 'IMMEDIATE') {
            targetEndDate = new Date(); // Right now
        } else if (urgency === 'TODAY') {
            // Set to 11:59:59 PM of today
            targetEndDate = new Date();
            targetEndDate.setHours(23, 59, 59, 999);
        } else {
            targetEndDate = new Date(requested_end_date);
        }

        // 3. Insert the Termination Request
        const insertReqQuery = `
            INSERT INTO service_terminations (
                booking_id, requested_by, urgency, requested_end_date, reason, status
            ) VALUES ($1, 'CLIENT', $2, $3, $4, 'PENDING')
            RETURNING termination_id, termination_code;
        `;
        const termRes = await client.query(insertReqQuery, [
            booking_id, urgency, targetEndDate, reason
        ]);

        // 4. Update the Booking Status to PENDING_TERMINATION
        await client.query(
            `UPDATE bookings SET status = 'PENDING_TERMINATION' WHERE booking_id = $1`,
            [booking_id]
        );

        await client.query('COMMIT');

        const terminationCode = termRes.rows[0].termination_code;

        // Notify client via WhatsApp (fire-and-forget)
        (async () => {
            try {
                const clientRes = await db.query(
                    `SELECT u.mobile_number, cp.full_name
                     FROM client_profiles cp
                     JOIN users u ON cp.user_id = u.user_id
                     WHERE cp.client_profile_id = $1`,
                    [booking.client_id]
                );
                if (clientRes.rows.length > 0) {
                    const { mobile_number, full_name } = clientRes.rows[0];
                    const endDateStr = targetEndDate.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' });
                    await sendClientTerminationRequested(mobile_number, full_name, terminationCode, endDateStr);
                }
            } catch (e) {
                console.error('[requestTermination] WhatsApp notify error:', e.message);
            }
        })();

        // Activity log (non-fatal)
        try {
            const clientNameResult = await db.query(
                'SELECT full_name FROM client_profiles WHERE client_profile_id = $1',
                [booking.client_id]
            );
            await logActivity({
                actorUserId: req.user?.user_id,
                actorName: clientNameResult.rows[0]?.full_name || 'Client',
                actorRole: extractActorRole(req.user?.role) || 'CLIENT',
                actionType: 'TERMINATION_REQUESTED',
                entityType: 'BOOKING',
                entityId: String(booking_id),
                details: { termination_id: termRes.rows[0].termination_id, urgency, requested_end_date, reason: reason || null }
            });
        } catch (logErr) {
            console.error('Activity log failed (requestTermination):', logErr.message);
        }

        res.status(201).json({
            status: 'success',
            message: "Termination request submitted successfully. Our team will review and confirm shortly.",
            data: {
                termination_id: termRes.rows[0].termination_id,
                termination_code: termRes.rows[0].termination_code,
                target_end_date: targetEndDate
            }
        });

    } catch (error) {
        await client.query('ROLLBACK');
        console.error("Termination Request Error:", error);
        res.status(500).json({ message: "Failed to process termination request." });
    } finally {
        client.release();
    }
};

exports.getPendingTerminationRequests = async (req, res) => {
    try {
        const query = `
            SELECT
                st.termination_id,
                st.termination_code,
                st.urgency,
                st.requested_end_date,
                st.reason,
                st.created_at as request_date,
                b.booking_id,
                b.booking_code,
                b.start_date,
                b.service_type,
                NULLIF(CONCAT_WS(' ', NULLIF(c.honorific, ''), c.full_name), '') AS client_name,
                c.primary_address as location,
                NULLIF(CONCAT_WS(' ', NULLIF(p.honorific, ''), p.full_name), '') as patient_name,
                b.client_id, b.patient_id,
                s.staff_profile_id,
                s.full_name as staff_name,
                s.staff_code,
                s.gender,
                COALESCE(fin.total_paid, 0) AS total_paid,
                COALESCE(fin.total_invoiced, 0) AS total_invoiced,
                COALESCE(fin.total_paid, 0) - COALESCE(fin.total_invoiced, 0) AS remaining_balance
            FROM service_terminations st
            JOIN bookings b ON st.booking_id = b.booking_id
            JOIN client_profiles c ON b.client_id = c.client_profile_id
            JOIN patient_profiles p ON b.patient_id = p.patient_id
            JOIN staff_profiles s ON b.assigned_staff_id = s.staff_profile_id
            LEFT JOIN (
                SELECT
                    booking_id,
                    COALESCE(SUM(CASE WHEN transaction_type = 'CREDIT' AND COALESCE(category::text, '') <> 'STAFF_SALARY' THEN amount ELSE 0 END), 0) AS total_paid,
                    COALESCE(SUM(CASE WHEN ${bookingChargeSql()} THEN amount ELSE 0 END), 0) AS total_invoiced
                FROM transactions
                GROUP BY booking_id
            ) fin ON fin.booking_id = b.booking_id
            WHERE st.status = 'PENDING'
            ORDER BY
                CASE WHEN st.urgency = 'IMMEDIATE' THEN 1
                     WHEN st.urgency = 'TODAY' THEN 2
                     ELSE 3 END,
                st.created_at ASC;
        `;

        const result = await db.query(query);

        res.status(200).json({
            status: 'success',
            count: result.rowCount,
            data: result.rows
        });

    } catch (error) {
        console.error("Get Pending Terminations Error:", error);
        res.status(500).json({ message: "Failed to fetch termination requests." });
    }
};

exports.getTerminationHistory = async (req, res) => {
    try {
        const query = `
            SELECT
                st.termination_id,
                st.termination_code,
                st.urgency,
                st.requested_end_date,
                st.end_date as official_end_date,
                st.status,
                st.reason,
                st.rejection_reason,
                st.created_at as request_date,
                b.booking_id,
                b.booking_code,
                b.start_date,
                b.service_type,
                NULLIF(CONCAT_WS(' ', NULLIF(c.honorific, ''), c.full_name), '') AS client_name,
                c.primary_address as location,
                NULLIF(CONCAT_WS(' ', NULLIF(p.honorific, ''), p.full_name), '') as patient_name,
                b.client_id, b.patient_id,
                s.staff_profile_id,
                s.full_name as staff_name,
                s.staff_code,
                s.gender,
                COALESCE(fin.total_paid, 0) AS total_paid,
                COALESCE(fin.total_invoiced, 0) AS total_invoiced,
                COALESCE(fin.total_paid, 0) - COALESCE(fin.total_invoiced, 0) AS remaining_balance
            FROM service_terminations st
            JOIN bookings b ON st.booking_id = b.booking_id
            JOIN client_profiles c ON b.client_id = c.client_profile_id
            JOIN patient_profiles p ON b.patient_id = p.patient_id
            JOIN staff_profiles s ON b.assigned_staff_id = s.staff_profile_id
            LEFT JOIN (
                SELECT
                    booking_id,
                    COALESCE(SUM(CASE WHEN transaction_type = 'CREDIT' AND COALESCE(category::text, '') <> 'STAFF_SALARY' THEN amount ELSE 0 END), 0) AS total_paid,
                    COALESCE(SUM(CASE WHEN ${bookingChargeSql()} THEN amount ELSE 0 END), 0) AS total_invoiced
                FROM transactions
                GROUP BY booking_id
            ) fin ON fin.booking_id = b.booking_id
            WHERE st.status != 'PENDING'
            ORDER BY st.created_at DESC;
        `;

        const result = await db.query(query);

        res.status(200).json({
            status: 'success',
            count: result.rowCount,
            data: result.rows
        });

    } catch (error) {
        console.error("Get Termination History Error:", error);
        res.status(500).json({ message: "Failed to fetch termination history." });
    }
};

exports.approveTerminationRequest = async (req, res) => {
    const { termination_id } = req.params;
    const { final_end_date, settlement_action = 'WALLET_DEPOSIT', settlement_note } = req.body;

    // This endpoint previously accepted any settlement_action unchecked. Each one
    // now moves money differently (see VALID_BOOKING_SETTLEMENT_ACTIONS), so it is
    // validated here the same way finalizeBookingState does.
    if (!VALID_BOOKING_SETTLEMENT_ACTIONS.includes(settlement_action)) {
        return res.status(400).json({
            status: 'error',
            message: `Invalid settlement_action. Must be one of: ${VALID_BOOKING_SETTLEMENT_ACTIONS.join(', ')}`,
            allowed_actions: VALID_BOOKING_SETTLEMENT_ACTIONS,
        });
    }

    if (settlement_action === 'NO_REFUND' && !settlement_note) {
        return res.status(400).json({
            status: 'error',
            message: 'settlement_note is required when waiving the balance as income',
        });
    }

    const client = await db.pool.connect();

    try {
        await client.query('BEGIN');

        // 1. Fetch the Termination and Booking Data
        const termRes = await client.query(
            `SELECT st.*, b.assigned_staff_id, b.client_id, b.start_date, b.status as booking_status
             FROM service_terminations st
             JOIN bookings b ON st.booking_id = b.booking_id
             WHERE st.termination_id = $1 FOR UPDATE`,
            [termination_id]
        );

        if (termRes.rows.length === 0) {
            await client.query('ROLLBACK');
            return res.status(404).json({ message: "Termination request not found." });
        }

        const request = termRes.rows[0];

        if (request.status !== 'PENDING') {
            await client.query('ROLLBACK');
            return res.status(400).json({ message: `Request is already ${request.status}.` });
        }

        // Determine the official end time (Admin override or the requested date)
        const officialEndDate = final_end_date ? new Date(final_end_date) : new Date(request.requested_end_date);
        const businessDate = await getBusinessDate(client);

        if (isFutureDate(toDateStr(officialEndDate), businessDate)) {
            // ── FUTURE: defer execution, keep the booking running/billed until then ──
            const alreadyScheduled = await hasOpenAction(client, request.booking_id, 'TERMINATION');
            if (alreadyScheduled) {
                await client.query('ROLLBACK');
                return res.status(400).json({ message: "A termination is already scheduled for this booking." });
            }

            await client.query(
                `UPDATE service_terminations SET status = 'SCHEDULED', end_date = $1 WHERE termination_id = $2`,
                [officialEndDate, termination_id]
            );

            if (request.booking_status === 'PENDING_TERMINATION') {
                await client.query(`UPDATE bookings SET status = 'ACTIVE' WHERE booking_id = $1`, [request.booking_id]);
            }

            await enqueueScheduledAction(client, {
                booking_id: request.booking_id,
                action_type: 'TERMINATION',
                effective_date: officialEndDate,
                payload: { settlement_action, settlement_note: settlement_note || null },
                termination_id,
                created_by: req.user?.user_id || null,
            });

            await client.query('COMMIT');

            logActivity({
                actorUserId: req.user?.user_id,
                actorRole: req.user?.role,
                actionType: 'TERMINATION_APPROVED',
                entityType: 'BOOKING',
                entityId: String(request.booking_id),
                details: { termination_id, scheduled: true, effective_date: toDateStr(officialEndDate), settlement_action },
            }).catch(err => console.error('Activity log failed:', err));

            return res.status(200).json({
                status: 'success',
                scheduled: true,
                message: `Termination scheduled for ${toDateStr(officialEndDate)}. The booking stays active and billed until then.`,
                data: { termination_id, booking_id: request.booking_id, effective_date: toDateStr(officialEndDate) }
            });
        }

        // ── TODAY / PAST: execute immediately ──
        const actorUserId = req.user?.user_id;
        const actorRole = extractActorRole(req.user?.role);
        const actorName = await getActorName(actorUserId);

        const undecided = await undecidedDaysResponse(client, {
            booking_id: request.booking_id, through: toDateStr(officialEndDate), confirmed: req.body?.confirm_undecided_days === true,
        });
        if (undecided.body) {
            await client.query('ROLLBACK');
            return res.status(409).json(undecided.body);
        }

        const { notify } = await executeTermination(client, {
            booking_id: request.booking_id,
            end_date: officialEndDate,
            settlement_action,
            settlement_note: settlement_note || null,
            termination_id,
            actorLabel: 'Admin approved termination',
            actor: { user_id: actorUserId, name: actorName, role: actorRole },
        });

        await client.query('COMMIT');

        notify();

        logActivity({
            actorUserId: req.user?.user_id,
            actorRole: req.user?.role,
            actionType: 'TERMINATION_APPROVED',
            entityType: 'BOOKING',
            entityId: String(request.booking_id),
            details: { termination_id, scheduled: false, effective_date: toDateStr(officialEndDate), settlement_action, closed_with_undecided_days: undecided.days.map(d => d.service_date) },
        }).catch(err => console.error('Activity log failed:', err));

        res.status(200).json({
            status: 'success',
            message: "Termination approved. Staff is now available and billing is finalized."
        });

    } catch (error) {
        await client.query('ROLLBACK');
        console.error("Approve Termination Error:", error);
        res.status(500).json({ message: "Failed to approve termination request." });
    } finally {
        client.release();
    }
};

exports.rejectTerminationRequest = async (req, res) => {
    const { termination_id } = req.params;
    const { reason } = req.body;

    if (!reason || !reason.trim()) {
        return res.status(400).json({ status: 'error', message: 'A reason is required when rejecting a termination request.' });
    }

    const client = await db.pool.connect();

    try {
        await client.query('BEGIN');

        const termRes = await client.query(
            `SELECT st.*, b.client_id, b.status as booking_status
             FROM service_terminations st
             JOIN bookings b ON st.booking_id = b.booking_id
             WHERE st.termination_id = $1 FOR UPDATE`,
            [termination_id]
        );

        if (termRes.rows.length === 0) {
            await client.query('ROLLBACK');
            return res.status(404).json({ status: 'error', message: 'Termination request not found.' });
        }

        const request = termRes.rows[0];

        if (request.status !== 'PENDING') {
            await client.query('ROLLBACK');
            return res.status(400).json({ status: 'error', message: `Request is already ${request.status}.` });
        }

        await client.query(
            `UPDATE service_terminations
             SET status = 'REJECTED', rejection_reason = $1, reviewed_by = $2, reviewed_at = NOW()
             WHERE termination_id = $3`,
            [reason.trim(), req.user?.user_id || null, termination_id]
        );

        // The booking was parked as PENDING_TERMINATION while this request was open — restore it.
        if (request.booking_status === 'PENDING_TERMINATION') {
            await client.query(`UPDATE bookings SET status = 'ACTIVE' WHERE booking_id = $1`, [request.booking_id]);
        }

        await client.query('COMMIT');

        // Notify the client (fire-and-forget, non-blocking)
        (async () => {
            try {
                const clientRes = await db.query(
                    `SELECT u.mobile_number, cp.full_name
                     FROM client_profiles cp JOIN users u ON cp.user_id = u.user_id
                     WHERE cp.client_profile_id = $1`,
                    [request.client_id]
                );
                if (clientRes.rows.length > 0) {
                    const { mobile_number, full_name } = clientRes.rows[0];
                    await sendSms(
                        mobile_number,
                        `VCare: Hi ${full_name}, your termination request (${request.termination_code}) was not approved. Reason: ${reason.trim()}. Please contact us if you have questions.`,
                        'termination_rejected'
                    );
                }
            } catch (e) {
                console.error('[rejectTerminationRequest] notify error:', e.message);
            }
        })();

        try {
            const actorRole = extractActorRole(req.user?.role);
            const actorName = await getActorName(req.user?.user_id);
            await logActivity({
                actorUserId: req.user?.user_id,
                actorName,
                actorRole,
                actionType: 'TERMINATION_REJECTED',
                entityType: 'booking',
                entityId: String(request.booking_id),
                details: { termination_id, booking_id: request.booking_id, reason: reason.trim() },
            });
        } catch (e) {
            console.error('[rejectTerminationRequest] activity log error:', e.message);
        }

        res.status(200).json({
            status: 'success',
            message: 'Termination request rejected. The booking remains active.'
        });

    } catch (error) {
        await client.query('ROLLBACK');
        console.error("Reject Termination Error:", error);
        res.status(500).json({ status: 'error', message: "Failed to reject termination request." });
    } finally {
        client.release();
    }
};

exports.forceStopBooking = async (req, res) => {
    const { booking_id } = req.params;
    // Admin can specify an exact date/time, or default to right now.
    // They can also type in the reason the client gave over the phone.
    const { target_end_date, reason, settlement_action, settlement_note } = req.body || {};

    if (settlement_action && !VALID_BOOKING_SETTLEMENT_ACTIONS.includes(settlement_action)) {
        return res.status(400).json({
            status: 'error',
            message: `Invalid settlement_action. Must be one of: ${VALID_BOOKING_SETTLEMENT_ACTIONS.join(', ')}`,
        });
    }

    const client = await db.pool.connect();

    try {
        await client.query('BEGIN');

        // 1. Fetch the Booking to ensure it exists and get the staff ID
        const bookingRes = await client.query(
            `SELECT status, assigned_staff_id, client_id, start_date 
             FROM bookings 
             WHERE booking_id = $1 FOR UPDATE`,
            [booking_id]
        );

        if (bookingRes.rows.length === 0) {
            await client.query('ROLLBACK');
            return res.status(404).json({ message: "Booking not found." });
        }

        const booking = bookingRes.rows[0];

        // If it's already terminated, stop here.
        if (booking.status === 'TERMINATED') {
            await client.query('ROLLBACK');
            return res.status(400).json({ message: "This booking is already terminated." });
        }

        // Determine the official cut-off time
        const officialEndDate = target_end_date ? new Date(target_end_date) : new Date();
        const businessDate = await getBusinessDate(client);
        const isFuture = isFutureDate(toDateStr(officialEndDate), businessDate);

        if (isFuture) {
            const alreadyScheduled = await hasOpenAction(client, booking_id, 'TERMINATION');
            if (alreadyScheduled) {
                await client.query('ROLLBACK');
                return res.status(400).json({ message: "A termination is already scheduled for this booking." });
            }
        }

        // 2. Handle the Paper Trail (service_terminations)
        // Let's check if the client already had a 'PENDING' request that the admin is just force-clearing
        const pendingTermRes = await client.query(
            `SELECT termination_id FROM service_terminations
             WHERE booking_id = $1 AND status = 'PENDING' FOR UPDATE`,
            [booking_id]
        );

        let termination_id;
        if (pendingTermRes.rows.length > 0) {
            // Client requested it earlier, Admin is approving it now via Force Stop
            termination_id = pendingTermRes.rows[0].termination_id;
            await client.query(
                `UPDATE service_terminations
                 SET status = $1, end_date = $2, reason = COALESCE($3, reason)
                 WHERE termination_id = $4`,
                [isFuture ? 'SCHEDULED' : 'APPROVED', officialEndDate, reason, termination_id]
            );
        } else {
            // Admin is doing this entirely manually over the phone, so we create the log
            const insertRes = await client.query(
                `INSERT INTO service_terminations (
                    booking_id, requested_by, urgency, requested_end_date, end_date, reason, status
                ) VALUES ($1, 'ADMIN', $2, $3, $3, $4, $5)
                RETURNING termination_id`,
                [
                    booking_id,
                    isFuture ? 'FUTURE' : 'IMMEDIATE',
                    officialEndDate,
                    reason || 'Admin forced stop via phone request',
                    isFuture ? 'SCHEDULED' : 'APPROVED'
                ]
            );
            termination_id = insertRes.rows[0].termination_id;
        }

        if (isFuture) {
            // Defer execution: keep the booking running/billed until the target date.
            await enqueueScheduledAction(client, {
                booking_id,
                action_type: 'TERMINATION',
                effective_date: officialEndDate,
                payload: {
                    settlement_action: settlement_action || 'WALLET_DEPOSIT',
                    settlement_note: settlement_note || null,
                },
                reason: reason || null,
                termination_id,
                created_by: req.user?.user_id || null,
            });

            await client.query('COMMIT');

            return res.status(200).json({
                status: 'success',
                scheduled: true,
                message: `Service stop scheduled for ${toDateStr(officialEndDate)}. The booking stays active until then.`,
                data: { booking_id, termination_id, effective_date: toDateStr(officialEndDate) }
            });
        }

        const undecided = await undecidedDaysResponse(client, {
            booking_id, through: toDateStr(officialEndDate), confirmed: req.body?.confirm_undecided_days === true,
        });
        if (undecided.body) {
            await client.query('ROLLBACK');
            return res.status(409).json(undecided.body);
        }

        // 3. Terminate the Booking
        await client.query(
            `UPDATE bookings 
     SET status = 'TERMINATED', actual_end_time = $2
     WHERE booking_id = $1`,
            [booking_id, officialEndDate]
        );
        // 4. Free up the Staff Member!
        // Key off the assignment record, not bookings.assigned_staff_id: a future-dated
        // SCHEDULED assignment reserves the staff (current_status = 'ASSIGNED') without
        // ever setting assigned_staff_id, so terminating before the start date would
        // otherwise strand the staff member as ASSIGNED forever.
        await client.query(
            `UPDATE staff_profiles sp
             SET current_status = 'AVAILABLE'
             FROM booking_staff_assignments bsa
             WHERE bsa.booking_id = $1
               AND bsa.status IN ('ACTIVE', 'SCHEDULED')
               AND sp.staff_profile_id = bsa.staff_profile_id
               AND NOT EXISTS (
                 SELECT 1 FROM booking_staff_assignments o
                 WHERE o.staff_profile_id = sp.staff_profile_id AND o.booking_id <> $1
                   AND o.status IN ('ACTIVE', 'SCHEDULED')
               )`,
            [booking_id]
        );

        // Close those assignments (ACTIVE and not-yet-started SCHEDULED) with the end date.
        await client.query(
            `UPDATE booking_staff_assignments
             SET service_end_date = $1, status = 'COMPLETED'
             WHERE booking_id = $2 AND status IN ('ACTIVE', 'SCHEDULED')`,
            [toDateStr(officialEndDate), booking_id]
        );

        // Cancel any pending future-assignment activation so the cron can't
        // re-reserve staff for a booking that has now ended.
        await client.query(
            `UPDATE scheduled_actions
             SET status = 'CANCELLED'
             WHERE booking_id = $1 AND action_type = 'ASSIGNMENT_START' AND status = 'SCHEDULED'`,
            [booking_id]
        );

        // =========================================================
        // 5. FINANCIAL SETTLEMENT
        // Routed through the shared settlement path so a force-stop honours the
        // admin's chosen action and always writes a ledger row — the same as every
        // other completion/termination. This replaces a legacy quote-based
        // `qty_days - daysWorked` calculation that credited wallet_balance directly
        // with no transaction record, always behaved as a wallet deposit whatever
        // the admin picked, and produced nothing at all for SHIFT_BASED bookings
        // (which have no qty_days and a zero daily_rate).
        // =========================================================

        const settlementSnapshot = await getBookingSettlementSnapshot(client, booking_id, officialEndDate);
        if (settlementSnapshot) {
            await applyBookingSettlement(
                client,
                settlementSnapshot,
                settlement_action || 'WALLET_DEPOSIT',
                settlement_note || null,
                reason || null,
                'Admin force stop'
            );
        }

        await client.query('COMMIT');

        // Fire-and-forget: notify client and staff
        (async () => {
            try {
                const endDateStr = officialEndDate.toLocaleDateString('en-GB');

                const infoRes = await db.query(
                    `SELECT
                        NULLIF(CONCAT_WS(' ', NULLIF(cp.honorific, ''), cp.full_name), '') AS client_name, cu.mobile_number AS client_mobile,
                        sp.full_name AS staff_name, su.mobile_number AS staff_mobile,
                        COALESCE((SELECT NULLIF(CONCAT_WS(' ', NULLIF(pph.honorific, ''), pph.full_name), '') FROM patient_profiles pph WHERE pph.patient_id = sr.patient_id), sr.patient_name) AS patient_name
                     FROM bookings b
                     JOIN client_profiles cp ON cp.client_profile_id = b.client_id
                     JOIN users cu ON cu.user_id = cp.user_id
                     LEFT JOIN staff_profiles sp ON sp.staff_profile_id = b.assigned_staff_id
                     LEFT JOIN users su ON su.user_id = sp.user_id
                     LEFT JOIN service_requests sr ON sr.request_id = b.request_id
                     WHERE b.booking_id = $1`,
                    [booking_id]
                );

                if (infoRes.rows.length > 0) {
                    const { client_name, client_mobile, staff_name, staff_mobile, patient_name } = infoRes.rows[0];
                    const patientDisplay = patient_name || 'the patient';
                    const notifications = [];

                    if (client_mobile) {
                        notifications.push(
                            sendClientForceTerminated(client_mobile, client_name, patientDisplay, endDateStr),
                            sendSms(client_mobile,
                                `VCare: Hi ${client_name}, your care arrangement for ${patientDisplay} has been ended effective ${endDateStr}. Please contact us if you have any questions.`,
                                'force_terminated_client'
                            )
                        );
                    }

                    if (staff_mobile) {
                        notifications.push(
                            sendStaffForceTerminated(staff_mobile, staff_name, patientDisplay, endDateStr),
                            sendSms(staff_mobile,
                                `VCare: Hi ${staff_name}, your assignment for ${patientDisplay} has been ended effective ${endDateStr}. Please contact the VCare office to confirm your availability.`,
                                'force_terminated_staff'
                            )
                        );
                    }

                    await Promise.allSettled(notifications);
                }
            } catch (e) {
                console.error('[forceStopBooking] Post-commit notification error:', e.message);
            }
        })();

        res.status(200).json({
            status: 'success',
            message: "Service forcefully stopped. Staff member is now available.",
            data: {
                booking_id,
                end_date: officialEndDate
            }
        });

    } catch (error) {
        await client.query('ROLLBACK');
        console.error("Force Stop Error:", error);
        res.status(500).json({ message: "Failed to force stop the service." });
    } finally {
        client.release();
    }
};

// Shared SELECT for the admin bookings list (client/patient/staff/salesperson joins + billing balance).
const buildBookingsListSql = (salesFilter) => `
            SELECT
                b.booking_id,
                b.client_id,
                b.booking_code,
                b.service_type,
                b.service_model,
                b.start_date,
                b.status,
                b.preferred_gender,
                b.created_at,
                b.service_mode,
                b.scheduled_end_time,
                b.actual_end_time,
                b.ot_rate,
                b.daily_rate,
                b.invoicing_mode,
                b.is_hospitalized,
                b.hospital_name,
                c.client_profile_id,
                c.client_code,
                NULLIF(CONCAT_WS(' ', NULLIF(c.honorific, ''), c.full_name), '') AS client_name,
                c.primary_address as client_address,
                uc.mobile_number as client_mobile,
                p.patient_id,
                NULLIF(CONCAT_WS(' ', NULLIF(p.honorific, ''), p.full_name), '') as patient_name,
                p.age as patient_age,
                p.relationship_to_client,
                p.medical_condition,
                s.staff_profile_id,
                s.staff_code,
                s.full_name as staff_name,
                us.mobile_number as staff_mobile,
                s.profile_picture_url,
                us.email as staff_email,
                coord.full_name as coordinator_name,
                sp.salesperson_id AS current_salesperson_id,
                sp.full_name AS salesperson_name,
                COALESCE(od.overdue, 0) AS overdue_amount,
                CASE
                    WHEN b.status = 'ACTIVE' AND b.daily_rate > 0 THEN
                        ROUND(
                            (COALESCE(bill.total_paid, 0) - COALESCE(bill.total_invoiced, 0))
                            / b.daily_rate, 1
                        )
                    ELSE NULL
                END AS balance_days_remaining,
                CASE
                    WHEN b.status = 'ACTIVE'
                    AND b.daily_rate > 0
                    AND (COALESCE(bill.total_paid, 0) - COALESCE(bill.total_invoiced, 0)) / b.daily_rate <= 1
                    THEN true
                    ELSE false
                END AS is_expiring_soon
            FROM bookings b
            LEFT JOIN client_profiles c ON b.client_id = c.client_profile_id
            LEFT JOIN users uc ON c.user_id = uc.user_id
            LEFT JOIN patient_profiles p ON b.patient_id = p.patient_id
            LEFT JOIN staff_profiles s ON b.assigned_staff_id = s.staff_profile_id
            LEFT JOIN users us ON s.user_id = us.user_id
            LEFT JOIN internal_staff coord ON coord.id = b.coordinator_staff_id
            LEFT JOIN (
                SELECT bsa.booking_id, bsa.salesperson_id, ist.full_name
                FROM booking_salesperson_assignments bsa
                JOIN internal_staff ist ON ist.id = bsa.salesperson_id
                WHERE bsa.is_current = true
            ) sp ON sp.booking_id = b.booking_id
            LEFT JOIN (
                SELECT
                    booking_id,
                    COALESCE(SUM(CASE WHEN transaction_type = 'CREDIT' AND COALESCE(category::text, '') != 'STAFF_SALARY' THEN amount ELSE 0 END), 0) AS total_paid,
                    COALESCE(SUM(CASE WHEN ${bookingChargeSql()} THEN amount ELSE 0 END), 0) AS total_invoiced
                FROM transactions
                GROUP BY booking_id
            ) bill ON bill.booking_id = b.booking_id
            LEFT JOIN ${bookingOverdueTableSql()} od ON od.booking_id = b.booking_id
            ${salesFilter}
`;

// Escape LIKE wildcards in user-supplied search text.
const escapeLike = (v) => String(v).replace(/[\\%_]/g, (m) => `\\${m}`);

exports.getAllBookings = async (req, res) => {
    try {
        const salespersonId = req.user?.salesperson_id;
        const params = [];
        let salesFilter = '';
        if (salespersonId) {
            params.push(salespersonId);
            salesFilter = `WHERE b.booking_id IN (SELECT booking_id FROM booking_salesperson_assignments WHERE salesperson_id = $${params.length})`;
        }
        const listSql = buildBookingsListSql(salesFilter);

        // Legacy behaviour (no pagination params): return everything. Still used by
        // pages such as Statements that need the full list.
        const paginated = req.query.page !== undefined || req.query.limit !== undefined;
        if (!paginated) {
            const result = await db.query(`${listSql} ORDER BY b.created_at DESC`, params);
            return res.status(200).json({
                status: 'success',
                count: result.rowCount,
                data: result.rows
            });
        }

        const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
        const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 25, 1), 100);
        const offset = (page - 1) * limit;

        // Search also narrows the tab counts; the other filters only narrow the page.
        const search = (req.query.search || '').trim();
        let searchExpr = 'TRUE';
        if (search) {
            params.push(`%${escapeLike(search)}%`);
            const i = params.length;
            searchExpr = `(
                base.booking_code ILIKE $${i}
                OR base.booking_id::text ILIKE $${i}
                OR base.client_name ILIKE $${i}
                OR base.patient_name ILIKE $${i}
                OR EXISTS (
                    SELECT 1 FROM booking_staff_assignments bsa
                    JOIN staff_profiles sp ON sp.staff_profile_id = bsa.staff_profile_id
                    WHERE bsa.booking_id = base.booking_id AND bsa.status = 'ACTIVE'
                      AND (sp.full_name ILIKE $${i} OR sp.staff_code ILIKE $${i})
                )
            )`;
        }

        const filterParts = [];
        const { status, service_model, hospitalized, salesperson, invoicing_mode, overdue } = req.query;
        if (status === 'EXPIRING_SOON') {
            filterParts.push('base.is_expiring_soon');
        } else if (status === 'ACTIVE') {
            // OVERDUE bookings are still running, just behind on payment.
            filterParts.push(`base.status IN ('ACTIVE', 'OVERDUE')`);
        } else if (status && status !== 'ALL') {
            params.push(status);
            filterParts.push(`base.status = $${params.length}`);
        }
        if (service_model && service_model !== 'ALL') {
            params.push(service_model);
            filterParts.push(`base.service_model = $${params.length}`);
        }
        // Daily-invoicing mode only applies to LIVE_IN bookings (others are always manual).
        if (invoicing_mode === 'AUTO' || invoicing_mode === 'MANUAL') {
            params.push(invoicing_mode);
            filterParts.push(`base.service_model = 'LIVE_IN' AND COALESCE(base.invoicing_mode, 'AUTO') = $${params.length}`);
        }
        if (hospitalized === 'true') filterParts.push('base.is_hospitalized');
        if (overdue === 'true') filterParts.push('base.overdue_amount > 0.005');
        if (salesperson === 'ASSIGNED') filterParts.push('base.current_salesperson_id IS NOT NULL');
        if (salesperson === 'UNASSIGNED') filterParts.push('base.current_salesperson_id IS NULL');
        const filterExpr = filterParts.length ? filterParts.join(' AND ') : 'TRUE';

        const filterParamCount = params.length;
        params.push(limit, offset);

        const pageSql = `
            WITH base AS (${listSql})
            SELECT
                base.*,
                (SELECT bsa.service_start_time
                   FROM booking_staff_assignments bsa
                   WHERE bsa.booking_id = base.booking_id
                     AND bsa.status IN ('ACTIVE', 'SCHEDULED')
                   ORDER BY bsa.service_start_date DESC
                   LIMIT 1) AS service_start_time,
                (SELECT MIN(bsa.service_start_date)::text
                   FROM booking_staff_assignments bsa
                   WHERE bsa.booking_id = base.booking_id
                     AND bsa.status = 'SCHEDULED') AS scheduled_start_date,
                (SELECT bp.paused_date::text
                   FROM booking_pauses bp
                   WHERE bp.booking_id = base.booking_id AND bp.resumed_at IS NULL
                   ORDER BY bp.paused_at DESC
                   LIMIT 1) AS paused_since,
                (SELECT COALESCE(json_agg(json_build_object(
                            'staff_profile_id', bsa.staff_profile_id,
                            'staff_code', sp.staff_code,
                            'full_name', sp.full_name,
                            'gender', sp.gender
                        ) ORDER BY sp.full_name), '[]')
                   FROM booking_staff_assignments bsa
                   JOIN staff_profiles sp ON bsa.staff_profile_id = sp.staff_profile_id
                   WHERE bsa.booking_id = base.booking_id
                     AND bsa.status = 'ACTIVE') AS current_staff
            FROM base
            WHERE ${searchExpr} AND ${filterExpr}
            ORDER BY base.created_at DESC, base.booking_id DESC
            LIMIT $${filterParamCount + 1} OFFSET $${filterParamCount + 2}
        `;

        const statsSql = `
            WITH base AS (${listSql})
            SELECT
                COUNT(*) FILTER (WHERE ${filterExpr})::int AS filtered_total,
                COUNT(*)::int AS "ALL",
                COUNT(*) FILTER (WHERE base.status IN ('ACTIVE', 'OVERDUE'))::int AS "ACTIVE",
                COUNT(*) FILTER (WHERE base.status = 'PENDING')::int AS "PENDING",
                COUNT(*) FILTER (WHERE base.status = 'PENDING_TERMINATION')::int AS "PENDING_TERMINATION",
                COUNT(*) FILTER (WHERE base.status = 'TERMINATED')::int AS "TERMINATED",
                COUNT(*) FILTER (WHERE base.status = 'COMPLETED')::int AS "COMPLETED",
                COUNT(*) FILTER (WHERE base.status = 'CANCELLED')::int AS "CANCELLED",
                COUNT(*) FILTER (WHERE base.status = 'PAUSED')::int AS "PAUSED",
                COUNT(*) FILTER (WHERE base.status = 'SCHEDULED')::int AS "SCHEDULED",
                COUNT(*) FILTER (WHERE base.is_expiring_soon)::int AS "EXPIRING_SOON",
                COUNT(*) FILTER (WHERE base.service_model = 'SHIFT_BASED')::int AS "SHIFT_BASED",
                COUNT(*) FILTER (WHERE base.service_model = 'VISITING')::int AS "VISITING",
                COUNT(*) FILTER (WHERE base.service_model = 'LIVE_IN')::int AS "LIVE_IN",
                COUNT(*) FILTER (WHERE base.service_model = 'LIVE_IN' AND COALESCE(base.invoicing_mode, 'AUTO') = 'AUTO')::int AS "INV_AUTO",
                COUNT(*) FILTER (WHERE base.service_model = 'LIVE_IN' AND base.invoicing_mode = 'MANUAL')::int AS "INV_MANUAL",
                COUNT(*) FILTER (WHERE base.is_hospitalized)::int AS hospitalized,
                COUNT(*) FILTER (WHERE base.overdue_amount > 0.005)::int AS "OVERDUE_ANY",
                COUNT(*) FILTER (WHERE base.status = 'COMPLETED' AND base.overdue_amount > 0.005)::int AS "COMPLETED_OVERDUE",
                COUNT(*) FILTER (WHERE base.current_salesperson_id IS NOT NULL)::int AS "ASSIGNED",
                COUNT(*) FILTER (WHERE base.current_salesperson_id IS NULL)::int AS "UNASSIGNED"
            FROM base
            WHERE ${searchExpr}
        `;

        const [pageResult, statsResult] = await Promise.all([
            db.query(pageSql, params),
            db.query(statsSql, params.slice(0, filterParamCount)),
        ]);

        const { filtered_total: total, ...counts } = statsResult.rows[0];
        const totalPages = Math.max(1, Math.ceil(total / limit));

        res.status(200).json({
            status: 'success',
            count: pageResult.rowCount,
            data: pageResult.rows,
            counts,
            pagination: {
                total,
                page,
                limit,
                total_pages: totalPages,
                has_next: page < totalPages,
            },
        });

    } catch (error) {
        console.error("Get All Bookings Error:", error);
        res.status(500).json({ message: 'Failed to fetch all bookings' });
    }
};

exports.extendBooking = async (req, res) => {
  const { booking_id } = req.params;
  const { additional_days, payment_amount, payment_method, notes } = req.body;

  if (!additional_days || additional_days <= 0) {
    return res.status(400).json({ status: 'error', message: 'Invalid additional_days value' });
  }

  const client = await db.pool.connect();

  try {
    await client.query('BEGIN');

    // Fetch the booking
    const bookingRes = await client.query(
      `SELECT * FROM bookings WHERE booking_id = $1 FOR UPDATE`,
      [booking_id]
    );

    if (!bookingRes.rows.length) {
      await client.query('ROLLBACK');
      return res.status(404).json({ status: 'error', message: 'Booking not found' });
    }

    const booking = bookingRes.rows[0];

    if (booking.service_model === 'SHIFT_BASED') {
      await client.query('ROLLBACK');
      return res.status(400).json({
        status: 'error',
        message: 'SHIFT_BASED bookings have no booking end date to extend. Use mark-overdue / resolve-overdue instead.'
      });
    }

    if (!['ACTIVE', 'OVERDUE'].includes(booking.status)) {
      await client.query('ROLLBACK');
      return res.status(400).json({
        status: 'error',
        message: `Cannot extend a booking with status ${booking.status}`
      });
    }

    // Calculate new scheduled_end_time
    // If overdue, extend from NOW rather than the old expired scheduled_end_time
    const baseDate = booking.status === 'OVERDUE' ? new Date() : new Date(booking.scheduled_end_time);
    const newScheduledEndTime = new Date(baseDate);
    newScheduledEndTime.setDate(newScheduledEndTime.getDate() + parseInt(additional_days));

    // Update the booking
    await client.query(
      `UPDATE bookings 
       SET scheduled_end_time = $1, status = 'ACTIVE'
       WHERE booking_id = $2`,
      [newScheduledEndTime, booking_id]
    );

    // Record the payment transaction if amount provided. In practice a
    // booking can only be extended once ACTIVE, meaning its registration fee
    // is already settled — but resolve/split defensively anyway rather than
    // assume, since computeRegFeeSplit is a cheap no-op once reg_fee_status
    // is PAID/WAIVED.
    if (payment_amount && payment_amount > 0) {
      const quoteRes = await client.query(
        `SELECT sr.active_quote_id as quote_id
           FROM service_requests sr WHERE sr.request_id = $1`,
        [booking.request_id]
      );
      const extendQuoteId = quoteRes.rows[0]?.quote_id || null;

      const regFeeSplit = extendQuoteId
        ? await computeRegFeeSplit(client, {
            client_id: booking.client_id,
            quote_id: extendQuoteId,
            amount: parseFloat(payment_amount),
            totalPaidBefore: parseFloat(booking.amount_paid || 0),
          })
        : { regFeePortion: 0, remainderAmount: payment_amount, regFeeItem: null };

      if (regFeeSplit.regFeePortion > 0) {
        await client.query(
          `INSERT INTO transactions (
            client_id, booking_id, quote_id, category, transaction_type,
            amount, payment_method, status, notes
          ) VALUES ($1, $2, $3, 'REGISTRATION_FEE', 'CREDIT', $4, $5, 'COMPLETED', $6)`,
          [
            booking.client_id,
            booking_id,
            extendQuoteId,
            regFeeSplit.regFeePortion,
            payment_method || 'BANK_TRANSFER',
            notes || `Booking extended by ${additional_days} days`
          ]
        );
      }

      if (regFeeSplit.remainderAmount > 0) {
        await client.query(
          `INSERT INTO transactions (
            client_id, booking_id, category, transaction_type,
            amount, payment_method, status, notes
          ) VALUES ($1, $2, 'CLIENT_PAYMENT', 'CREDIT', $3, $4, 'COMPLETED', $5)`,
          [
            booking.client_id,
            booking_id,
            regFeeSplit.remainderAmount,
            payment_method || 'BANK_TRANSFER',
            notes || `Booking extended by ${additional_days} days`
          ]
        );
      }

      // Only when this payment wrote a fee entry: PAID must always be backed by the ledger.
      if (regFeeSplit.regFeeItem && regFeeSplit.regFeePortion > 0) {
        const newTotalPaid = parseFloat(booking.amount_paid || 0) + parseFloat(payment_amount);
        if (newTotalPaid >= parseFloat(regFeeSplit.regFeeItem.amount)) {
          try {
            await settleRegistrationFee(client, {
              client_id: booking.client_id,
              regFeeItem: regFeeSplit.regFeeItem,
              verified_by: req.user?.user_id || null,
              creditSalespersonForRegistration,
            });
          } catch (regFeeErr) {
            console.error('Registration fee settlement check failed (extendBooking):', regFeeErr.message);
          }
        }
      }
    }

    await client.query('COMMIT');

    res.status(200).json({
      status: 'success',
      message: `Booking extended by ${additional_days} days.`,
      data: {
        booking_id,
        new_scheduled_end_time: newScheduledEndTime,
        status: 'ACTIVE'
      }
    });

  } catch (error) {
    await client.query('ROLLBACK');
    console.error('extendBooking error:', error);
    res.status(500).json({ status: 'error', message: 'Failed to extend booking' });
  } finally {
    client.release();
  }
};

/**
 * @route   POST /api/bookings/:booking_id/mark-overdue
 * @desc    Manual overdue flag for SHIFT_BASED bookings. There is no automatic
 *          cron-driven overdue detection for this model (the day-level paid-vs-
 *          delivered comparison is only an approximation — the Shift Bank ledger
 *          is authoritative). An admin who sees more shifts delivered than paid
 *          for picks the date it went over and flags the booking OVERDUE by hand.
 * @access  Private (SUPER_ADMIN, COORDINATOR, ACCOUNTS)
 */
exports.markShiftBookingOverdue = async (req, res) => {
  const { booking_id } = req.params;
  const { as_of_date, reason } = req.body;

  if (!as_of_date) {
    return res.status(400).json({ status: 'error', message: 'as_of_date is required' });
  }

  const client = await db.pool.connect();
  try {
    await client.query('BEGIN');

    const bookingRes = await client.query(
      `SELECT booking_id, client_id, service_model, status FROM bookings WHERE booking_id = $1 FOR UPDATE`,
      [booking_id]
    );
    if (!bookingRes.rows.length) {
      await client.query('ROLLBACK');
      return res.status(404).json({ status: 'error', message: 'Booking not found' });
    }
    const booking = bookingRes.rows[0];

    if (booking.service_model !== 'SHIFT_BASED') {
      await client.query('ROLLBACK');
      return res.status(400).json({ status: 'error', message: 'Manual overdue marking only applies to SHIFT_BASED bookings' });
    }
    if (!['ACTIVE', 'OVERDUE'].includes(booking.status)) {
      await client.query('ROLLBACK');
      return res.status(400).json({ status: 'error', message: `Cannot mark a booking with status ${booking.status} as overdue` });
    }

    await client.query(`UPDATE bookings SET status = 'OVERDUE' WHERE booking_id = $1`, [booking_id]);

    await client.query(
      `INSERT INTO client_alerts (booking_id, client_id, alert_type, message, sent_at)
       VALUES ($1, $2, 'MANUAL_OVERDUE', $3, NOW())`,
      [
        booking_id,
        booking.client_id,
        `Manually flagged overdue as of ${as_of_date} by ${req.user?.email || req.user?.mobile_number || 'admin'}${reason ? ` — ${reason}` : ''}`
      ]
    );

    await client.query('COMMIT');

    logActivity({
      actorUserId: req.user?.user_id,
      actorRole: req.user?.role,
      actionType: 'BOOKING_MARKED_OVERDUE',
      entityType: 'BOOKING',
      entityId: String(booking_id),
      details: { as_of_date, reason: reason || null },
    }).catch(err => console.error('Activity log failed:', err));

    res.status(200).json({ status: 'success', message: 'Booking flagged as OVERDUE', data: { booking_id, status: 'OVERDUE' } });
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('markShiftBookingOverdue error:', error);
    res.status(500).json({ status: 'error', message: 'Failed to mark booking overdue' });
  } finally {
    client.release();
  }
};

/**
 * @route   POST /api/bookings/:booking_id/resolve-overdue
 * @desc    Clears a manually-set OVERDUE flag on a SHIFT_BASED booking back to
 *          ACTIVE (e.g. once the client tops up payment). Purely manual, mirrors
 *          markShiftBookingOverdue.
 * @access  Private (SUPER_ADMIN, COORDINATOR, ACCOUNTS)
 */
exports.resolveShiftBookingOverdue = async (req, res) => {
  const { booking_id } = req.params;
  const { notes } = req.body;

  const client = await db.pool.connect();
  try {
    await client.query('BEGIN');

    const bookingRes = await client.query(
      `SELECT booking_id, client_id, service_model, status FROM bookings WHERE booking_id = $1 FOR UPDATE`,
      [booking_id]
    );
    if (!bookingRes.rows.length) {
      await client.query('ROLLBACK');
      return res.status(404).json({ status: 'error', message: 'Booking not found' });
    }
    const booking = bookingRes.rows[0];

    if (booking.service_model !== 'SHIFT_BASED') {
      await client.query('ROLLBACK');
      return res.status(400).json({ status: 'error', message: 'Manual overdue resolution only applies to SHIFT_BASED bookings' });
    }
    if (booking.status !== 'OVERDUE') {
      await client.query('ROLLBACK');
      return res.status(400).json({ status: 'error', message: 'Booking is not currently OVERDUE' });
    }

    await client.query(`UPDATE bookings SET status = 'ACTIVE' WHERE booking_id = $1`, [booking_id]);

    await client.query(
      `INSERT INTO client_alerts (booking_id, client_id, alert_type, message, sent_at)
       VALUES ($1, $2, 'MANUAL_OVERDUE_RESOLVED', $3, NOW())`,
      [
        booking_id,
        booking.client_id,
        `Overdue flag cleared by ${req.user?.email || req.user?.mobile_number || 'admin'}${notes ? ` — ${notes}` : ''}`
      ]
    );

    await client.query('COMMIT');

    logActivity({
      actorUserId: req.user?.user_id,
      actorRole: req.user?.role,
      actionType: 'BOOKING_OVERDUE_RESOLVED',
      entityType: 'BOOKING',
      entityId: String(booking_id),
      details: { notes: notes || null },
    }).catch(err => console.error('Activity log failed:', err));

    res.status(200).json({ status: 'success', message: 'Booking resolved back to ACTIVE', data: { booking_id, status: 'ACTIVE' } });
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('resolveShiftBookingOverdue error:', error);
    res.status(500).json({ status: 'error', message: 'Failed to resolve overdue booking' });
  } finally {
    client.release();
  }
};

// Swapping staff on a LIVE_IN booking never closes the outgoing staff's
// assignment. Both are simply ACTIVE and concurrent from the swap date onward —
// the booking naturally shows two staff on that day and every day after, until
// someone explicitly logs the outgoing staff's out-time (see
// closeStaffAssignment below), which is the only thing that ever closes it. If
// that never happens, they stay on the booking indefinitely — that is the
// intended behaviour, not a bug: the client wants this driven by what actually
// happened (an out-time being logged), not by a date picked in advance.
//
// The mirror case — the incoming staff's in-time never gets logged — needs no
// special handling here at all: the new assignment already exists from the
// swap date, and any day nobody logs an in-time for it is just an ordinary
// "mark absent" day through the existing attendance flow
// (dailyAttendanceController.markAbsent). The booking keeps running; the day
// they do show up and log an in-time, it's an ordinary worked day again.
//
// Exception: a BACKDATED swap can carry old_staff_out_time, the departure that
// already happened. Then the outgoing assignment is closed in this same request
// (endAssignmentAt), there is no overlap, and none of the below applies.
//
// From the swap date onward, bookings.invoicing_mode is forced to MANUAL — this
// is a one-way switch the admin has to consciously undo later (see
// updateInvoicingMode) once the booking is back to a single clean staff member.
// This is what "the admin has full control over the invoice/pay" actually means
// in practice: it routes every subsequent day through the same PENDING/decide
// flow that already exists for manually-invoiced LIVE_IN bookings, for as long
// as it takes to resolve. Staff pay follows the same idea but needs no manual
// flag — see cron/dailyInvoicing.js, which skips auto-pay for every assignment
// on a booking whenever more than one is concurrently ACTIVE, and resumes on
// its own the moment the booking is back down to one.
exports.swapStaff = async (req, res) => {
    const { booking_id } = req.params;
    const {
        new_staff_id,
        swap_reason,
        new_staff_start_date,
        // Optional overrides
        new_daily_rate,
        new_ot_rate,
        new_scheduled_end_time,
        // What the incoming staff member is PAID per day. Applies to their
        // assignment only — never touches bookings.daily_rate (client billing).
        new_staff_daily_rate,
        // The incoming staff's first logged in_time, if already known. Optional —
        // if omitted, their first day (and every day after, until logged) is just
        // an ordinary un-logged LIVE_IN day, handled by the existing attendance UI.
        new_staff_in_time: rawNewStaffInTime,
        // Backdated swaps only: who gets paid for the days between the swap date
        // and today that the cron already settled — { old_staff_days, new_staff_days }.
        // See dailyAttendanceController.applyBackdatedSwapPay.
        backdated_pay,
        // Backdated swaps only, optional: when the outgoing staff actually left
        // (full ISO timestamp). When given, their assignment is closed right here
        // instead of being left open for a later "Log out & close" — the swap
        // already happened, so there is no overlap still to come.
        old_staff_out_time: rawOldStaffOutTime,
        // Optional: the outgoing staff member is going on leave rather than leaving
        // the booking for good - { start_date, end_date, out_time }. They are relieved
        // from duty on start_date (their assignment closes with out_time, immediately
        // when that date has arrived, otherwise via a scheduled STAFF_RELIEVE) and an
        // admin-approved leave is logged for start_date..end_date, same as the Leave
        // Requests screen would.
        old_staff_leave,
        // Schedule the outgoing staff member's departure for a FUTURE date without
        // naming a replacement yet (new_staff_id omitted). If none is chosen by that
        // date the booking is paused; one chosen earlier turns this into a normal
        // swap (see scheduledActionsController.assignReplacement). scheduled_out_time
        // is optional — it defaults to the end of the swap date.
        no_replacement,
        scheduled_out_time: rawScheduledOutTime,
    } = req.body;
    // Admin-typed clock times are Asia/Colombo wall-clock; pin zone-less strings (see utils/clockTime).
    const new_staff_in_time = normalizeClockTime(rawNewStaffInTime);
    const old_staff_out_time = normalizeClockTime(rawOldStaffOutTime);
    const scheduled_out_time = normalizeClockTime(rawScheduledOutTime);

    if (!new_staff_id && !no_replacement) {
        return res.status(400).json({ status: 'error', message: 'new_staff_id is required' });
    }
    if (!new_staff_id && !(await userHasPermission(req.user, 'BOOKING_PAUSE'))) {
        return res.status(403).json({ status: 'error', message: 'Scheduling a swap with no replacement can pause the booking, which needs the BOOKING_PAUSE permission.' });
    }

    const oldStaffDays = Array.isArray(backdated_pay?.old_staff_days) ? backdated_pay.old_staff_days : [];
    const newStaffDays = Array.isArray(backdated_pay?.new_staff_days) ? backdated_pay.new_staff_days : [];
    // Same permissions the standalone versions of each money move require.
    const neededPermissions = [
        oldStaffDays.some(d => d?.pay === false) && 'ATTENDANCE_MARK_ABSENT',
        oldStaffDays.some(d => d?.pay === true && d.amount !== undefined && d.amount !== null && d.amount !== '') && 'BOOKING_CORRECT_AMOUNT',
        newStaffDays.length > 0 && 'ATTENDANCE_CONFIRM_SALARY',
    ].filter(Boolean);
    if (old_staff_leave && !(await userHasPermission(req.user, 'STAFF_LEAVE_CREATE'))) {
        return res.status(403).json({ status: 'error', message: 'You need the STAFF_LEAVE_CREATE permission to send the outgoing staff member on leave.' });
    }
    for (const permissionKey of neededPermissions) {
        if (!(await userHasPermission(req.user, permissionKey))) {
            return res.status(403).json({ status: 'error', message: `You need the ${permissionKey} permission to decide pay for the backdated days.` });
        }
    }

    const client = await db.pool.connect();

    try {
        await client.query('BEGIN');

        // 1. Lock the booking row first, then fetch related display fields separately.
        const bookingLockRes = await client.query(
            `SELECT booking_id, status, assigned_staff_id, client_id, patient_id, service_model
             FROM bookings
             WHERE booking_id = $1
             FOR UPDATE`,
            [booking_id]
        );

        if (!bookingLockRes.rows.length) {
            await client.query('ROLLBACK');
            return res.status(404).json({ status: 'error', message: 'Booking not found' });
        }

        const booking = bookingLockRes.rows[0];

        if (booking.service_model === 'SHIFT_BASED') {
            await client.query('ROLLBACK');
            return res.status(400).json({
                status: 'error',
                message: 'SHIFT_BASED bookings have multiple concurrent staff per shift. Use POST /api/bookings/:booking_id/shift-slots/:shift_slot_id/reassign-staff instead.'
            });
        }

        const bookingRes = await client.query(
            `SELECT b.*,
                    sp.full_name as old_staff_name,
                    u.mobile_number as old_staff_mobile,
                    NULLIF(CONCAT_WS(' ', NULLIF(cp.honorific, ''), cp.full_name), '') AS client_name,
                    uc.mobile_number as client_mobile,
                    NULLIF(CONCAT_WS(' ', NULLIF(p.honorific, ''), p.full_name), '') as patient_name
             FROM bookings b
             LEFT JOIN staff_profiles sp ON b.assigned_staff_id = sp.staff_profile_id
             LEFT JOIN users u ON sp.user_id = u.user_id
             LEFT JOIN client_profiles cp ON b.client_id = cp.client_profile_id
             LEFT JOIN users uc ON cp.user_id = uc.user_id
             LEFT JOIN patient_profiles p ON b.patient_id = p.patient_id
             WHERE b.booking_id = $1`,
            [booking_id]
        );

        const bookingDetail = bookingRes.rows[0] || booking;

        const activeAssignmentRes = await client.query(
            `SELECT
                bsa.staff_profile_id,
                sp.full_name as staff_name,
                sp.designation,
                bsa.service_start_date,
                bsa.service_end_date,
                bsa.assignment_id
             FROM booking_staff_assignments bsa
             JOIN staff_profiles sp ON bsa.staff_profile_id = sp.staff_profile_id
             WHERE bsa.booking_id = $1
               AND bsa.status = 'ACTIVE'
             ORDER BY bsa.assigned_on DESC
             LIMIT 1
             FOR UPDATE`,
            [booking_id]
        );

        const activeAssignment = activeAssignmentRes.rows[0] || null;
        const currentStaffId = booking.assigned_staff_id || activeAssignment?.staff_profile_id || null;
        const currentStaffName = bookingDetail.old_staff_name || activeAssignment?.staff_name || null;

        if (!currentStaffId) {
            await client.query('ROLLBACK');
            return res.status(400).json({
                status: 'error',
                message: 'No staff is currently assigned to this booking, so a swap cannot be performed yet.'
            });
        }

        if (!['ACTIVE', 'OVERDUE'].includes(booking.status)) {
            await client.query('ROLLBACK');
            return res.status(400).json({
                status: 'error',
                message: `Cannot swap staff on a booking with status ${booking.status}`
            });
        }

        // 1.5 Swap scheduled with no replacement yet: queue the outgoing staff member's
        // departure only. Nothing is reserved and nobody else is touched.
        if (!new_staff_id) {
            const reject = async (message) => {
                await client.query('ROLLBACK');
                return res.status(400).json({ status: 'error', message });
            };
            if (booking.service_model !== 'LIVE_IN') {
                return reject('Scheduling a swap with no replacement is only available for live-in bookings. For shift-based bookings, use the shift reassignment.');
            }
            const swapDateStr = toDateStr(new_staff_start_date);
            const todayStr = await getBusinessDate(client);
            if (!swapDateStr || !isFutureDate(swapDateStr, todayStr)) {
                return reject('A swap with no replacement must be scheduled for a future date.');
            }
            if (old_staff_out_time || oldStaffDays.length > 0 || newStaffDays.length > 0) {
                return reject('Past-day pay decisions only apply to a backdated swap, not a scheduled one.');
            }
            if (await hasOpenAction(client, booking_id, 'STAFF_SWAP')) {
                return reject('A staff swap is already scheduled for this booking.');
            }
            const outgoing = (await client.query(
                `SELECT assignment_id, service_start_date
                 FROM booking_staff_assignments
                 WHERE booking_id = $1 AND staff_profile_id = $2 AND status = 'ACTIVE'
                   AND service_end_date IS NULL AND shift_slot_id IS NULL
                 ORDER BY service_start_date DESC LIMIT 1
                 FOR UPDATE`,
                [booking_id, currentStaffId]
            )).rows[0];
            if (!outgoing) {
                return reject(`${currentStaffName || 'The current staff member'} has no open assignment on this booking to end.`);
            }
            const outTime = scheduled_out_time || `${swapDateStr}T23:59:00+05:30`;
            if (toDateStr(outTime) !== swapDateStr) {
                return reject(`The log-out time must fall on the swap date (${swapDateStr}).`);
            }

            // Optional leave: starts on the swap date (that's when they're relieved).
            let noReplacementLeave = null;
            const leaveActor = old_staff_leave ? await getActorName(req.user.user_id) : null;
            if (old_staff_leave) {
                const leaveEnd = toDateStr(old_staff_leave.end_date);
                if (!leaveEnd) return reject('The leave needs an end date.');
                if (leaveEnd < swapDateStr) return reject('Leave end date cannot be before the swap date.');
                noReplacementLeave = await createApprovedLeave(client, {
                    staff_profile_id: currentStaffId, start_date: swapDateStr, end_date: leaveEnd,
                    out_time: outTime, reason: swap_reason || null,
                    actorUserId: req.user.user_id, actorName: leaveActor,
                });
                noReplacementLeave.conflicts = await findLeaveConflicts(client, {
                    staff_profile_id: currentStaffId, start_date: swapDateStr, end_date: leaveEnd, exclude_booking_id: booking_id,
                });
            }

            await enqueueScheduledAction(client, {
                booking_id,
                action_type: 'STAFF_SWAP',
                effective_date: swapDateStr,
                payload: {
                    old_staff_id: currentStaffId,
                    old_assignment_id: outgoing.assignment_id,
                    new_staff_id: null,
                    new_assignment_id: null,
                    swap_reason: swap_reason || null,
                    out_time: new Date(outTime).toISOString(),
                    swapped_by: req.user.user_id,
                    leave: noReplacementLeave
                        ? { leave_id: noReplacementLeave.leave.leave_id, start_date: swapDateStr, end_date: toDateStr(old_staff_leave.end_date) }
                        : null,
                },
                reason: swap_reason || null,
                created_by: req.user.user_id,
            });

            await client.query('COMMIT');

            if (noReplacementLeave) {
                notifyLeaveApproved(noReplacementLeave);
                logActivity({
                    actorUserId: req.user.user_id, actorName: leaveActor, actorRole: extractActorRole(req.user.role),
                    actionType: 'LEAVE_LOGGED_BY_ADMIN', entityType: 'STAFF_LEAVE', entityId: String(noReplacementLeave.leave.leave_id),
                    details: { staff_profile_id: currentStaffId, start_date: swapDateStr, end_date: toDateStr(old_staff_leave.end_date), days: noReplacementLeave.days, reason: swap_reason || null, booking_id, via: 'STAFF_SWAP' },
                }).catch((e) => console.error('Activity log failed (swap leave):', e.message));
            }
            logActivity({
                actorUserId: req.user.user_id, actorName: await getActorName(req.user.user_id), actorRole: extractActorRole(req.user.role),
                actionType: 'STAFF_SWAP_SCHEDULED_NO_REPLACEMENT', entityType: 'BOOKING', entityId: String(booking_id),
                details: { booking_id, old_staff_id: currentStaffId, effective_date: swapDateStr, swap_reason: swap_reason || null },
            }).catch((e) => console.error('Activity log failed (no-replacement swap):', e.message));

            return res.status(200).json({
                status: 'success',
                scheduled: true,
                no_replacement: true,
                message: `${currentStaffName || 'The current staff member'} is scheduled to leave this booking on ${swapDateStr} with no replacement chosen yet. Pick one before then to make it a normal swap; otherwise the booking pauses that day.`,
                data: { booking_id, effective_date: swapDateStr, leave: noReplacementLeave?.leave || null, leave_conflicts: noReplacementLeave?.conflicts || [] },
            });
        }

        // 2. Verify new staff exists and is available
        const newStaffRes = await client.query(
            `SELECT sp.staff_profile_id, sp.full_name, sp.current_status, sp.can_dual_book,
                    u.mobile_number as staff_mobile
             FROM staff_profiles sp
             JOIN users u ON sp.user_id = u.user_id
             WHERE sp.staff_profile_id = $1`,
            [new_staff_id]
        );

        if (!newStaffRes.rows.length) {
            await client.query('ROLLBACK');
            return res.status(404).json({ status: 'error', message: 'New staff member not found' });
        }

        const newStaff = newStaffRes.rows[0];

        // 2.5 If the incoming staff's start date is in the future, defer the swap:
        //     reserve them now, keep the current staff working/billed, and let the
        //     cron flip the new assignment on on the effective date. The outgoing
        //     staff's assignment is never touched by any of this — see the header.
        const businessDate = await getBusinessDate(client);
        const requestedSwapDateStr = new_staff_start_date ? toDateStr(new_staff_start_date) : businessDate;

        if (newStaff.current_status !== 'AVAILABLE') {
            // current_status is a live snapshot that only flips back to AVAILABLE when
            // an assignment is explicitly closed out (or a termination/completion
            // executes), so it lags a staff member whose other commitment(s) will have
            // ended before this swap's effective date. Only block on a genuine
            // date-overlapping assignment elsewhere.
            const conflictRes = await client.query(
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
                [new_staff_id, booking_id, requestedSwapDateStr]
            );
            if (conflictRes.rows.length >= conflictThreshold(newStaff.can_dual_book)) {
                await client.query('ROLLBACK');
                return res.status(400).json({
                    status: 'error',
                    message: `${newStaff.full_name} is not available for assignment (status: ${newStaff.current_status})`
                });
            }
        }

        if (requestedSwapDateStr < businessDate && activeAssignment?.service_start_date
            && requestedSwapDateStr < toDateStr(activeAssignment.service_start_date)) {
            await client.query('ROLLBACK');
            return res.status(400).json({
                status: 'error',
                message: `The swap date can't be before ${currentStaffName || 'the current staff member'} started (${toDateStr(activeAssignment.service_start_date)}).`
            });
        }

        // Outgoing staff going on leave: the leave starts when they are relieved.
        let leaveInput = null;
        if (old_staff_leave) {
            const leaveStart = toDateStr(old_staff_leave.start_date);
            const leaveEnd = toDateStr(old_staff_leave.end_date);
            const leaveOutDate = toDateStr(old_staff_leave.out_time);
            const fail = (message) => Object.assign(new Error(message), { statusCode: 400 });
            if (!leaveStart || !leaveEnd) throw fail('The leave needs a start date and an end date.');
            if (leaveEnd < leaveStart) throw fail('Leave end date cannot be before its start date.');
            if (leaveStart < requestedSwapDateStr) throw fail(`The leave can't start before ${newStaff.full_name} takes over (${requestedSwapDateStr}) - nobody would be on duty.`);
            if (!old_staff_leave.out_time || !leaveOutDate) throw fail(`Enter the time ${currentStaffName || 'the outgoing staff member'} logs out.`);
            if (leaveOutDate !== leaveStart) throw fail(`The log-out time must fall on the leave's start date (${leaveStart}).`);
            if (old_staff_out_time) throw fail('Send either old_staff_out_time or old_staff_leave, not both.');
            leaveInput = { start_date: leaveStart, end_date: leaveEnd, out_time: old_staff_leave.out_time };
        }
        // The open whole-booking assignment that the leave relieves.
        const openOldAssignment = async () => (await client.query(
            `SELECT assignment_id, staff_profile_id, service_start_date
             FROM booking_staff_assignments
             WHERE booking_id = $1 AND staff_profile_id = $2 AND status = 'ACTIVE'
               AND service_end_date IS NULL AND shift_slot_id IS NULL
             ORDER BY service_start_date DESC
             LIMIT 1
             FOR UPDATE`,
            [booking_id, currentStaffId]
        )).rows[0] || null;
        const leaveActorName = leaveInput ? await getActorName(req.user.user_id) : null;

        if (isFutureDate(requestedSwapDateStr, businessDate)) {
            if (oldStaffDays.length > 0 || newStaffDays.length > 0 || old_staff_out_time) {
                await client.query('ROLLBACK');
                return res.status(400).json({ status: 'error', message: 'Past-day pay decisions only apply to a backdated swap, not a scheduled one.' });
            }
            const alreadyScheduled = await hasOpenAction(client, booking_id, 'STAFF_SWAP');
            if (alreadyScheduled) {
                await client.query('ROLLBACK');
                return res.status(400).json({ status: 'error', message: 'A staff swap is already scheduled for this booking.' });
            }

            const newDailyRate = (new_staff_daily_rate !== undefined && new_staff_daily_rate !== null && new_staff_daily_rate !== '' && Number(new_staff_daily_rate) >= 0)
                ? Number(new_staff_daily_rate)
                : (new_daily_rate ?? bookingDetail.daily_rate ?? bookingDetail.quote_daily_rate ?? 0);
            const insertRes = await client.query(
                `INSERT INTO booking_staff_assignments
                    (booking_id, staff_profile_id, assigned_on, assigned_by, daily_rate,
                     service_start_date, service_end_date, amount_allocated, status)
                 VALUES ($1, $2, NOW(), $3, $4, $5, NULL, NULL, 'SCHEDULED')
                 RETURNING assignment_id`,
                [booking_id, new_staff_id, req.user.user_id, newDailyRate, requestedSwapDateStr]
            );
            const newAssignmentId = insertRes.rows[0].assignment_id;

            // Reserve the incoming staff so they aren't double-booked before the swap date.
            await client.query(
                `UPDATE staff_profiles SET current_status = 'ASSIGNED' WHERE staff_profile_id = $1`,
                [new_staff_id]
            );

            await enqueueScheduledAction(client, {
                booking_id,
                action_type: 'STAFF_SWAP',
                effective_date: requestedSwapDateStr,
                payload: {
                    old_staff_id: currentStaffId,
                    new_staff_id,
                    new_assignment_id: newAssignmentId,
                    swap_reason: swap_reason || null,
                    new_daily_rate: new_daily_rate ?? null,
                    new_ot_rate: new_ot_rate ?? null,
                    new_scheduled_end_time: new_scheduled_end_time ?? null,
                    swapped_by: req.user.user_id,
                    new_staff_in_time: new_staff_in_time || null,
                },
                reason: swap_reason || null,
                created_by: req.user.user_id,
            });

            let scheduledLeave = null;
            if (leaveInput) {
                const oldAssignment = await openOldAssignment();
                if (!oldAssignment) throw Object.assign(new Error(`${currentStaffName || 'The outgoing staff member'} has no open assignment on this booking to relieve.`), { statusCode: 400 });
                if (await hasOpenAction(client, booking_id, 'STAFF_RELIEVE')) throw Object.assign(new Error('A leave relief is already scheduled for this booking.'), { statusCode: 400 });
                scheduledLeave = await createApprovedLeave(client, {
                    staff_profile_id: currentStaffId, ...leaveInput, reason: swap_reason || null,
                    actorUserId: req.user.user_id, actorName: leaveActorName,
                });
                await enqueueScheduledAction(client, {
                    booking_id,
                    action_type: 'STAFF_RELIEVE',
                    effective_date: leaveInput.start_date,
                    payload: {
                        assignment_id: oldAssignment.assignment_id,
                        staff_profile_id: currentStaffId,
                        out_time: new Date(leaveInput.out_time).toISOString(),
                        leave_id: scheduledLeave.leave.leave_id,
                        leave_start: leaveInput.start_date,
                        leave_end: leaveInput.end_date,
                    },
                    reason: swap_reason || null,
                    created_by: req.user.user_id,
                });
                scheduledLeave.conflicts = await findLeaveConflicts(client, {
                    staff_profile_id: currentStaffId, start_date: leaveInput.start_date, end_date: leaveInput.end_date, exclude_booking_id: booking_id,
                });
            }

            await client.query('COMMIT');

            if (scheduledLeave) {
                notifyLeaveApproved(scheduledLeave);
                logActivity({
                    actorUserId: req.user.user_id, actorName: leaveActorName, actorRole: extractActorRole(req.user.role),
                    actionType: 'LEAVE_LOGGED_BY_ADMIN', entityType: 'STAFF_LEAVE', entityId: String(scheduledLeave.leave.leave_id),
                    details: { staff_profile_id: currentStaffId, start_date: leaveInput.start_date, end_date: leaveInput.end_date, days: scheduledLeave.days, reason: swap_reason || null, booking_id, via: 'STAFF_SWAP' },
                }).catch((e) => console.error('Activity log failed (swap leave):', e.message));
            }

            return res.status(200).json({
                status: 'success',
                scheduled: true,
                message: scheduledLeave
                    ? `Staff swap to ${newStaff.full_name} scheduled for ${requestedSwapDateStr}. ${currentStaffName || 'Current staff'} goes on leave ${leaveInput.start_date} to ${leaveInput.end_date} and is relieved from this booking on ${leaveInput.start_date}.${scheduledLeave.conflicts.length ? ` Heads-up: they are also assigned to ${scheduledLeave.conflicts.length} other booking(s) during that leave.` : ''}`
                    : `Staff swap to ${newStaff.full_name} scheduled for ${requestedSwapDateStr}. ${currentStaffName || 'Current staff'} stays on the booking — nothing closes their assignment until an out-time is logged for them.`,
                data: { booking_id, new_staff_id, effective_date: requestedSwapDateStr, leave: scheduledLeave?.leave || null, leave_conflicts: scheduledLeave?.conflicts || [] }
            });
        }

        // 3. Log the swap. The outgoing staff's assignment is left exactly as it
        // is — this is the whole point of the new model: no boundary date is
        // picked up front, so there is nothing to compute or validate here.
        const oldStaffId = currentStaffId;

        await client.query(
            `INSERT INTO staff_swaps
                (booking_id, old_staff_id, new_staff_id, swap_reason, swapped_at, swapped_by)
             VALUES ($1, $2, $3, $4, NOW(), $5)`,
            [booking_id, oldStaffId, new_staff_id, swap_reason || null, req.user.user_id]
        );

        // 4. Open the new assignment ACTIVE and open-ended, starting today (or the
        // requested date) — concurrent with the outgoing staff's still-open one.
        const newDailyRate = (new_staff_daily_rate !== undefined && new_staff_daily_rate !== null && new_staff_daily_rate !== '' && Number(new_staff_daily_rate) >= 0)
                ? Number(new_staff_daily_rate)
                : (new_daily_rate ?? bookingDetail.daily_rate ?? bookingDetail.quote_daily_rate ?? 0);
        const newAssignmentRes = await client.query(
            `INSERT INTO booking_staff_assignments
                (booking_id, staff_profile_id, assigned_on, assigned_by, daily_rate,
                 service_start_date, service_end_date, amount_allocated, status)
             VALUES ($1, $2, NOW(), $3, $4, $5, NULL, NULL, 'ACTIVE')
             RETURNING assignment_id`,
            [booking_id, new_staff_id, req.user.user_id, newDailyRate, requestedSwapDateStr]
        );
        const newAssignmentId = newAssignmentRes.rows[0].assignment_id;

        if (new_staff_in_time) {
            await applyPartialAttendanceTime(client, {
                booking_id, assignment_id: newAssignmentId,
                service_date: requestedSwapDateStr, in_time: new_staff_in_time,
            });
        }

        // 4.5 Backdated swap: re-decide the days the cron already paid the outgoing
        // staff for, and decide the incoming staff's days, in this same commit.
        let backdatedPayResult = null;
        if (oldStaffDays.length > 0 || newStaffDays.length > 0) {
            backdatedPayResult = await applyBackdatedSwapPay(client, {
                booking_id,
                outgoing_staff_id: oldStaffId,
                new_assignment_id: newAssignmentId,
                swap_date: requestedSwapDateStr,
                business_date: businessDate,
                oldStaffDays,
                newStaffDays,
                reason: swap_reason || null,
                deciderUserId: req.user.user_id,
                deciderName: await getAttendanceDeciderName(req.user.user_id),
            });
        }

        // 4.6 Backdated swap where the outgoing staff's departure is already known:
        // close their assignment on that day now.
        let oldStaffClosedOn = null;
        // A leave that has already started relieves the outgoing staff right now, with
        // the log-out time entered for its start date.
        const leaveStartedNow = Boolean(leaveInput) && leaveInput.start_date <= businessDate;
        const closeOutTime = old_staff_out_time || (leaveStartedNow ? new Date(leaveInput.out_time).toISOString() : null);
        if (closeOutTime) {
            const outDateStr = toDateStr(closeOutTime);
            if (!outDateStr) {
                const err = new Error('old_staff_out_time is not a valid timestamp');
                err.statusCode = 400;
                throw err;
            }
            if (outDateStr < requestedSwapDateStr || outDateStr > businessDate) {
                const err = new Error(`The outgoing staff's out-time must be between the swap date (${requestedSwapDateStr}) and today.`);
                err.statusCode = 400;
                throw err;
            }
            const oldAssignmentRes = await client.query(
                `SELECT assignment_id, staff_profile_id, service_start_date
                 FROM booking_staff_assignments
                 WHERE booking_id = $1 AND staff_profile_id = $2 AND status = 'ACTIVE'
                   AND service_end_date IS NULL AND shift_slot_id IS NULL
                 ORDER BY service_start_date DESC
                 LIMIT 1
                 FOR UPDATE`,
                [booking_id, oldStaffId]
            );
            const oldAssignment = oldAssignmentRes.rows[0];
            if (!oldAssignment) {
                const err = new Error(`${currentStaffName || 'The outgoing staff member'} has no open assignment on this booking to close.`);
                err.statusCode = 400;
                throw err;
            }
            oldStaffClosedOn = await endAssignmentAt(client, { booking_id, assignment: oldAssignment, out_time: closeOutTime });
        }

        // 4.7 Log the leave itself. A leave starting later keeps them on the booking
        // until then; a scheduled STAFF_RELIEVE closes their assignment that day.
        let loggedLeave = null;
        if (leaveInput) {
            loggedLeave = await createApprovedLeave(client, {
                staff_profile_id: currentStaffId, ...leaveInput, reason: swap_reason || null,
                actorUserId: req.user.user_id, actorName: leaveActorName,
            });
            if (leaveStartedNow) {
                await markOnLeaveIfActiveToday(client, currentStaffId, leaveInput.start_date, leaveInput.end_date);
            } else {
                const oldAssignment = await openOldAssignment();
                if (!oldAssignment) throw Object.assign(new Error(`${currentStaffName || 'The outgoing staff member'} has no open assignment on this booking to relieve.`), { statusCode: 400 });
                if (await hasOpenAction(client, booking_id, 'STAFF_RELIEVE')) throw Object.assign(new Error('A leave relief is already scheduled for this booking.'), { statusCode: 400 });
                await enqueueScheduledAction(client, {
                    booking_id,
                    action_type: 'STAFF_RELIEVE',
                    effective_date: leaveInput.start_date,
                    payload: {
                        assignment_id: oldAssignment.assignment_id,
                        staff_profile_id: currentStaffId,
                        out_time: new Date(leaveInput.out_time).toISOString(),
                        leave_id: loggedLeave.leave.leave_id,
                        leave_start: leaveInput.start_date,
                        leave_end: leaveInput.end_date,
                    },
                    reason: swap_reason || null,
                    created_by: req.user.user_id,
                });
            }
            loggedLeave.conflicts = await findLeaveConflicts(client, {
                staff_profile_id: currentStaffId, start_date: leaveInput.start_date, end_date: leaveInput.end_date, exclude_booking_id: booking_id,
            });
        }

        // 5. Point the booking at the incoming staff. Invoicing is forced to manual
        // while two staff are concurrently on the booking — see the function header
        // for why. A backdated swap that already closed the outgoing side never
        // creates that overlap, so it leaves the invoicing mode alone.
        const stillConcurrentRes = await client.query(
            `SELECT COUNT(*)::int AS n FROM booking_staff_assignments
             WHERE booking_id = $1 AND status = 'ACTIVE' AND shift_slot_id IS NULL`,
            [booking_id]
        );
        const forceManual = stillConcurrentRes.rows[0].n > 1;
        const updateFields = [`assigned_staff_id = $1`];
        // Remembers the mode being replaced so closing the outgoing staff's assignment can
        // restore it (services/invoicingMode.js).
        if (forceManual) updateFields.push(FORCE_MANUAL_FOR_SWAP_SQL);
        const updateValues = [new_staff_id];
        let paramCount = 2;

        if (new_daily_rate !== undefined) {
            updateFields.push(`daily_rate = $${paramCount}`);
            updateValues.push(new_daily_rate);
            paramCount++;
        }
        if (new_ot_rate !== undefined) {
            updateFields.push(`ot_rate = $${paramCount}`);
            updateValues.push(new_ot_rate);
            paramCount++;
        }
        if (new_scheduled_end_time !== undefined) {
            updateFields.push(`scheduled_end_time = $${paramCount}`);
            updateValues.push(new Date(new_scheduled_end_time));
            paramCount++;
        }
        updateValues.push(booking_id);
        await client.query(
            `UPDATE bookings SET ${updateFields.join(', ')} WHERE booking_id = $${paramCount}`,
            updateValues
        );

        // The outgoing staff is NOT freed here unless 4.6 closed their assignment
        // (endAssignmentAt frees them) — otherwise they are still actively on this
        // booking until their out-time closes it (see closeStaffAssignment below).
        await client.query(
            `UPDATE staff_profiles SET current_status = 'ASSIGNED' WHERE staff_profile_id = $1`,
            [new_staff_id]
        );

        // A backdated swap that already closed the outgoing side leaves one clean staff
        // member: if an earlier swap had forced this booking to manual, put it back now.
        const invoicingRestored = !forceManual
            ? await restoreAutoInvoicingIfSwapResolved(client, booking_id)
            : false;

        await client.query('COMMIT');

        if (invoicingRestored) {
            logActivity({
                actorUserId: req.user.user_id,
                actorRole: extractActorRole(req.user.role),
                actionType: 'INVOICING_MODE_UPDATED',
                entityType: 'BOOKING',
                entityId: String(booking_id),
                details: { invoicing_mode: 'AUTO', automatic: true, reason: 'Staff swap completed — restored automatic invoicing' },
            }).catch(err => console.error('Activity log failed:', err));
        }

        // 6. Activity log (non-fatal — must not roll back the committed swap)
        try {
            const actorName = await getActorName(req.user.user_id);
            await logActivity({
                actorUserId: req.user.user_id,
                actorName,
                actorRole: extractActorRole(req.user.role),
                actionType: 'STAFF_SWAPPED',
                entityType: 'BOOKING',
                entityId: booking_id,
                details: {
                    booking_id,
                    old_staff_name: currentStaffName || null,
                    old_staff_id: oldStaffId,
                    new_staff_name: newStaff.full_name,
                    new_staff_id: new_staff_id,
                    swap_reason: swap_reason || null,
                    swap_date: requestedSwapDateStr,
                    invoicing_mode: forceManual ? 'MANUAL' : 'UNCHANGED',
                    old_staff_closed_on: oldStaffClosedOn,
                    backdated_pay: backdatedPayResult,
                    old_staff_leave: loggedLeave ? { leave_id: loggedLeave.leave.leave_id, start_date: leaveInput.start_date, end_date: leaveInput.end_date } : null,
                }
            });
            if (loggedLeave) {
                await logActivity({
                    actorUserId: req.user.user_id,
                    actorName,
                    actorRole: extractActorRole(req.user.role),
                    actionType: 'LEAVE_LOGGED_BY_ADMIN',
                    entityType: 'STAFF_LEAVE',
                    entityId: String(loggedLeave.leave.leave_id),
                    details: { staff_profile_id: currentStaffId, start_date: leaveInput.start_date, end_date: leaveInput.end_date, days: loggedLeave.days, reason: swap_reason || null, booking_id, via: 'STAFF_SWAP' },
                });
            }
        } catch (logErr) {
            console.error('Activity log error (non-fatal):', logErr);
        }
        if (loggedLeave) notifyLeaveApproved(loggedLeave);

        // 7. Fire-and-forget notifications
        (async () => {
            try {
                const swapDate = new Date().toLocaleDateString('en-GB');

                const supplementRes = await db.query(
                    `SELECT COALESCE(sr.location_address, cp.primary_address, '') AS location,
                            COALESCE(p.medical_condition, 'None specified') AS conditions
                     FROM bookings b
                     LEFT JOIN service_requests sr ON b.request_id = sr.request_id
                     LEFT JOIN patient_profiles p ON b.patient_id = p.patient_id
                     LEFT JOIN client_profiles cp ON b.client_id = cp.client_profile_id
                     WHERE b.booking_id = $1`,
                    [booking_id]
                );

                const supp = supplementRes.rows[0] || {};
                const patientName = bookingDetail.patient_name || 'the patient';
                const location = supp.location || 'the client location';
                const conditions = supp.conditions || 'None specified';
                const clientMobile = bookingDetail.client_mobile;
                const clientName = bookingDetail.client_name;
                const oldMobile = bookingDetail.old_staff_mobile;
                const notifications = [];

                // The outgoing staff's assignment has NOT ended — they're still on
                // duty alongside the incoming staff — so this is a heads-up, not the
                // "assignment ended" notice. A backdated swap that already closed it
                // has nothing to ask them to do.
                if (oldMobile && currentStaffName && !oldStaffClosedOn && !loggedLeave) {
                    notifications.push(
                        sendSms(oldMobile,
                            `VCare: Hi ${currentStaffName}, ${newStaff.full_name} has been assigned to take over ${patientName}'s care. Please log your out-time once your shift ends.`,
                            'staff_swap_outgoing'
                        )
                    );
                }

                if (newStaff.staff_mobile) {
                    notifications.push(
                        sendStaffNewAssignment(newStaff.staff_mobile, newStaff.full_name, patientName, location, conditions, swapDate),
                        sendSms(newStaff.staff_mobile,
                            `VCare: Hi ${newStaff.full_name}, you have a new assignment for ${patientName} at ${location}. Please contact the VCare office for full details.`,
                            'staff_new_assignment'
                        )
                    );
                }

                if (clientMobile) {
                    notifications.push(
                        sendClientStaffSwapped(clientMobile, clientName, patientName, newStaff.full_name, swapDate),
                        sendSms(clientMobile,
                            `VCare: Hi ${clientName}, your caregiver for ${patientName} has been updated to ${newStaff.full_name}. Contact us if you have any questions.`,
                            'client_staff_swapped'
                        )
                    );
                }

                await Promise.allSettled(notifications);
            } catch (notifErr) {
                console.error('[swapStaff] Notification error (non-fatal):', notifErr.message);
            }
        })();

        res.status(200).json({
            status: 'success',
            message: loggedLeave
                ? `Staff swap recorded. ${currentStaffName || 'Current staff'} goes on leave ${leaveInput.start_date} to ${leaveInput.end_date} and ${leaveStartedNow ? `was relieved from this booking on ${oldStaffClosedOn}` : `will be relieved from this booking on ${leaveInput.start_date}`}; ${newStaff.full_name} is on duty.${loggedLeave.conflicts.length ? ` Heads-up: they are also assigned to ${loggedLeave.conflicts.length} other booking(s) during that leave.` : ''}${forceManual ? ' Invoicing for this booking is manual until they are relieved and you switch it back.' : ''}`
            : oldStaffClosedOn
                ? `Staff swap recorded. ${currentStaffName || 'Current staff'}'s assignment ended on ${oldStaffClosedOn}; ${newStaff.full_name} is now on duty.`
                : `Staff swap recorded. ${currentStaffName || 'Current staff'} stays on the booking until their out-time is logged; ${newStaff.full_name} is also now on duty. Invoicing for this booking is now manual until you switch it back.`,
            data: {
                booking_id,
                old_staff: currentStaffName,
                new_staff: newStaff.full_name,
                swap_date: requestedSwapDateStr,
                old_staff_closed_on: oldStaffClosedOn,
                invoicing_mode: forceManual ? 'MANUAL' : undefined,
                backdated_pay: backdatedPayResult,
                leave: loggedLeave?.leave || null,
                leave_conflicts: loggedLeave?.conflicts || [],
            }
        });

    } catch (error) {
        await client.query('ROLLBACK');
        if (error.statusCode) {
            return res.status(error.statusCode).json({ status: 'error', message: error.message });
        }
        console.error('swapStaff error:', error);
        res.status(500).json({ status: 'error', message: 'Failed to swap staff member' });
    } finally {
        client.release();
    }
};

// Decides the pay for an assignment's boundary days, having first checked that the
// days asked for really are its first/last day. Shared by the close-out path (which
// closes and settles in one commit) and the settle-only path used for assignments a
// scheduled termination or completion already ended overnight.
const settleAssignmentDays = async (client, { booking_id, assignment, settlement_days, user }) => {
    const allowed = boundaryDatesFor(assignment);
    const days = settlement_days.map(d => ({ ...d, service_date: toDateStr(d.service_date) }));

    const stray = days.find(d => !allowed.includes(d.service_date));
    if (stray) {
        const err = new Error(`${stray.service_date} is not this assignment's first or last day, so its pay can't be settled here.`);
        err.statusCode = 400;
        throw err;
    }

    return settleBoundaryPay(client, {
        booking_id,
        assignment_id: assignment.assignment_id,
        days,
        deciderUserId: user?.user_id,
        deciderName: await getAttendanceDeciderName(user?.user_id),
    });
};

// Undoes money that a late-recorded log-out leaves wrong, for every day AFTER an
// assignment's new end date (inside the caller's transaction):
//  - salary the cron already paid this staff member for those days is reversed
//    (row → REVOKED, original CREDIT kept as audit trail) — they weren't there;
//  - with reverseInvoices (the log-out emptied the booking, so those days are now
//    paused), the client's INVOICED days are reversed back to their wallet and any
//    still-PENDING invoice seeds are marked SKIPPED — a paused booking isn't billed.
const reverseDaysAfterAssignmentEnd = async (client, {
    booking_id, client_id, assignment, end_date, reverseInvoices, userId, userName,
}) => {
    const reason = `Logged out on ${end_date} — day falls after their assignment ended`;
    const salaries = [];
    const invoices = [];

    const paidRes = await client.query(
        `SELECT attendance_id, service_date::text AS service_date, salary_amount
         FROM staff_daily_attendance
         WHERE assignment_id = $1 AND service_date > $2 AND salary_status = 'PAID'
         ORDER BY service_date
         FOR UPDATE`,
        [assignment.assignment_id, end_date]
    );
    for (const row of paidRes.rows) {
        const amount = Number(row.salary_amount || 0);
        const reversalTransactionId = amount > 0
            ? await reverseStaffSalary(client, {
                staff_profile_id: assignment.staff_profile_id, booking_id, amount,
                notes: `Reversal of ${row.service_date} salary — ${reason}`,
                work_date: row.service_date,
            })
            : null;
        await client.query(
            `UPDATE staff_daily_attendance
             SET salary_status = 'REVOKED', reversal_transaction_id = $1, revoked_at = NOW(),
                 revoked_by_user_id = $2, revoked_by_name = $3, revoke_reason = $4, updated_at = NOW()
             WHERE attendance_id = $5`,
            [reversalTransactionId, userId, userName, reason, row.attendance_id]
        );
        salaries.push({ service_date: row.service_date, amount });
    }

    if (reverseInvoices) {
        const pauseReason = `Booking paused from ${end_date} — no staff on duty`;
        const invRes = await client.query(
            `SELECT daily_invoice_id, service_date::text AS service_date, status, amount
             FROM booking_daily_invoices
             WHERE booking_id = $1 AND service_date > $2 AND status IN ('INVOICED', 'PENDING')
             ORDER BY service_date
             FOR UPDATE`,
            [booking_id, end_date]
        );
        // Which days were actually paid is decided before anything is reversed, from a fresh allocation.
        await reconcileBookingDays(client, booking_id);
        const paidBefore = new Map();
        let cancelledUnpaidTotal = 0;
        for (const inv of invRes.rows) {
            if (inv.status === 'INVOICED') paidBefore.set(inv.daily_invoice_id, await paidOnDay(client, inv.daily_invoice_id));
        }
        for (const inv of invRes.rows) {
            if (inv.status === 'PENDING') {
                await client.query(
                    `UPDATE booking_daily_invoices
                     SET status = 'SKIPPED', decided_by_user_id = $1, decided_by_name = $2, decided_at = NOW(), updated_at = NOW(),
                         notes = $4
                     WHERE daily_invoice_id = $3`,
                    [userId, userName, inv.daily_invoice_id, pauseReason]
                );
                invoices.push({ service_date: inv.service_date, action: 'SKIPPED' });
                continue;
            }
            const amount = Number(inv.amount || 0);
            // A day the client never paid is cancelled with no charge — there is nothing to refund.
            // ...and only if the booking really owes for it: cash sitting elsewhere on the booking means
            // the day was paid in practice (isDayReallyUnpaid).
            const unpaid = await isDayReallyUnpaid(client, {
                booking_id, amount, allocatedUnpaid: amount > 0.005 && (paidBefore.get(inv.daily_invoice_id) || 0) <= 0.005,
            });
            if (unpaid) cancelledUnpaidTotal += amount;
            const reversalTransactionId = unpaid
                ? await cancelUnpaidServiceInvoice(client, {
                    booking_id, client_id, amount, serviceDate: inv.service_date, reason: pauseReason,
                })
                : await reverseServiceInvoice(client, {
                    booking_id, client_id, amount,
                    notes: `Reversal of ${inv.service_date} invoice — ${pauseReason}`,
                    settlementAction: 'WALLET_REFUND',
                });
            const dayAction = unpaid ? 'NO_CHARGE' : 'WALLET_REFUND';
            await client.query(
                `UPDATE booking_daily_invoices
                 SET status = 'REVOKED', reversal_transaction_id = $1, revoked_at = NOW(), revoked_by_user_id = $2,
                     revoked_by_name = $3, revoke_reason = $4, settlement_action = $6, updated_at = NOW()
                 WHERE daily_invoice_id = $5`,
                [reversalTransactionId, userId, userName, pauseReason, inv.daily_invoice_id, dayAction]
            );
            await releaseDay(client, inv.daily_invoice_id, 'Day revoked');
            invoices.push({ service_date: inv.service_date, action: unpaid ? 'CANCELLED_UNPAID' : 'REFUNDED', amount });
        }
        await reconcileBookingDays(client, booking_id);
        await releaseCancelledDaySurplus(client, booking_id, cancelledUnpaidTotal);
    }

    return { salaries, invoices };
};

// PATCH /api/bookings/:booking_id/assignments/:assignment_id/close-out
// body: { out_time, settlement_days? }
// Closes an open-ended assignment — the only thing that ever does. Used to end
// the outgoing staff's side of a swap once they've actually left, and to log any
// staff member out on any day up to today: sets service_end_date/status, logs the
// out-time, and frees the staff member (unless they hold another open assignment
// elsewhere). See swapStaff's header for why an assignment is never closed
// automatically.
//
// If that leaves the booking with no ACTIVE staff, the booking is PAUSED from the
// log-out day (LIVE_IN only) — or shown as SCHEDULED to start when a replacement
// is already booked for later. Money for days after the log-out day is undone by
// reverseDaysAfterAssignmentEnd.
//
// settlement_days carries the pay decision for this assignment's first and last
// day, which were deliberately left PENDING for its whole run (see
// settleBoundaryPay). Closing and settling commit together so the admin can't end
// up with a closed assignment whose ends are half-decided. It stays optional: an
// assignment closed without it shows up as unsettled and can be settled later
// through settleAssignmentBoundaryPay.
exports.closeStaffAssignment = async (req, res) => {
    const { booking_id, assignment_id } = req.params;
    const { out_time, settlement_days } = req.body;

    if (!out_time) {
        return res.status(400).json({ status: 'error', message: 'out_time is required' });
    }

    const client = await db.pool.connect();
    try {
        await client.query('BEGIN');

        const assignmentRes = await client.query(
            `SELECT assignment_id, staff_profile_id, status, service_start_date, service_end_date
             FROM booking_staff_assignments
             WHERE assignment_id = $1 AND booking_id = $2
             FOR UPDATE`,
            [assignment_id, booking_id]
        );
        if (assignmentRes.rows.length === 0) {
            await client.query('ROLLBACK');
            return res.status(404).json({ status: 'error', message: 'Assignment not found for this booking' });
        }
        const assignment = assignmentRes.rows[0];

        if (assignment.status !== 'ACTIVE' || assignment.service_end_date) {
            await client.query('ROLLBACK');
            return res.status(409).json({ status: 'error', message: 'This assignment is already closed' });
        }

        // This only ever closes the OUTGOING side of a swap — the booking must
        // still have another ACTIVE assignment covering it afterward. Closing the
        // sole remaining assignment would leave the booking ACTIVE with no staff
        // at all and no way for the cron to notice, since every downstream check
        // (invoicing, pending-invoice seeding) assumes an ACTIVE LIVE_IN booking
        // always has at least one active assignment.
        let otherActiveRes = await client.query(
            `SELECT 1 FROM booking_staff_assignments
             WHERE booking_id = $1 AND status = 'ACTIVE' AND assignment_id != $2
             LIMIT 1`,
            [booking_id, assignment_id]
        );

        // No other ACTIVE assignment yet, but a replacement's swap may already be
        // queued and due (e.g. a same-day STAFF_SWAP whose SCHEDULED assignment
        // hasn't been flipped to ACTIVE because the nightly pre-billing cron
        // hasn't run yet today). Rather than making the admin wait for the cron,
        // execute that due swap inline so its incoming assignment goes ACTIVE
        // before we decide whether closing the outgoing one would leave the
        // booking uncovered.
        if (otherActiveRes.rows.length === 0) {
            const businessDate = await getBusinessDate(client);
            const dueSwapRes = await client.query(
                `SELECT * FROM scheduled_actions
                 WHERE booking_id = $1 AND action_type = 'STAFF_SWAP'
                   AND payload->>'new_staff_id' IS NOT NULL
                   AND status = 'SCHEDULED' AND effective_date <= $2
                 ORDER BY effective_date ASC
                 LIMIT 1
                 FOR UPDATE`,
                [booking_id, businessDate]
            );
            const dueSwap = dueSwapRes.rows[0] || null;
            if (dueSwap) {
                const actorName = await getActorName(req.user?.user_id);
                const { notify } = await dispatchScheduledAction(client, dueSwap, {
                    user_id: req.user?.user_id || null,
                    name: actorName,
                    role: extractActorRole(req.user?.role),
                });
                await client.query(
                    `UPDATE scheduled_actions SET status = 'EXECUTED', executed_at = NOW() WHERE action_id = $1`,
                    [dueSwap.action_id]
                );
                if (notify) notify().catch((e) => console.error('[closeStaffAssignment] due-swap notify error:', e.message));

                otherActiveRes = await client.query(
                    `SELECT 1 FROM booking_staff_assignments
                     WHERE booking_id = $1 AND status = 'ACTIVE' AND assignment_id != $2
                     LIMIT 1`,
                    [booking_id, assignment_id]
                );
            }
        }

        // Logging out the LAST staff member leaves nobody on the booking, so the
        // booking is paused from the log-out day (see below). That is a pause in
        // its own right, so it needs the pause permission as well.
        const leavesNoStaff = otherActiveRes.rows.length === 0;
        const bookingRowRes = await client.query(
            `SELECT status, service_model, assigned_staff_id, client_id FROM bookings WHERE booking_id = $1 FOR UPDATE`,
            [booking_id]
        );
        const bookingRow = bookingRowRes.rows[0];
        if (leavesNoStaff) {
            if (bookingRow.service_model !== 'LIVE_IN') {
                await client.query('ROLLBACK');
                return res.status(400).json({ status: 'error', message: 'This is the only active staff member on this booking. Swap in a replacement first, or pause the booking instead.' });
            }
            if (!['ACTIVE', 'OVERDUE'].includes(bookingRow.status)) {
                await client.query('ROLLBACK');
                return res.status(400).json({ status: 'error', message: `This booking is ${bookingRow.status} and can't be paused.` });
            }
            if (!(await userHasPermission(req.user, 'BOOKING_PAUSE'))) {
                await client.query('ROLLBACK');
                return res.status(403).json({ status: 'error', message: 'Logging out the last staff member pauses the booking, which needs the BOOKING_PAUSE permission.' });
            }
        }

        const closeDateStr = toDateStr(out_time);
        const startDateStr = toDateStr(assignment.service_start_date);
        const businessDate = await getBusinessDate(client);

        // Same day is legitimate — a client can reject a staff member on arrival, so
        // they start and leave within hours. Earlier than the start never is.
        if (closeDateStr < startDateStr) {
            await client.query('ROLLBACK');
            return res.status(400).json({
                status: 'error',
                message: `The out-time can't be before this staff member started (${startDateStr}).`
            });
        }
        if (closeDateStr > businessDate) {
            await client.query('ROLLBACK');
            return res.status(400).json({ status: 'error', message: "An out-time can't be in the future." });
        }

        await endAssignmentAt(client, { booking_id, assignment, out_time });

        // A log-out recorded after the fact (any earlier day) leaves this staff
        // member auto-paid for days they were no longer there — and, when it empties
        // the booking, the client invoiced for days inside what is now a pause.
        const afterEnd = await reverseDaysAfterAssignmentEnd(client, {
            booking_id,
            client_id: bookingRow.client_id,
            assignment,
            end_date: closeDateStr,
            reverseInvoices: leavesNoStaff,
            userId: req.user?.user_id || null,
            userName: await getAttendanceDeciderName(req.user?.user_id),
        });

        let pausedFrom = null;
        if (leavesNoStaff) {
            await enterPauseInTxn(client, {
                booking_id,
                paused_date: closeDateStr,
                reason: `No staff on the booking after ${closeDateStr} — last staff member logged out`,
                userId: req.user?.user_id || null,
                userName: await getActorName(req.user?.user_id),
            });
            pausedFrom = closeDateStr;
            // A replacement already booked for a future date means the booking is
            // waiting to restart, not open-endedly paused — show it that way. The
            // replacement's ASSIGNMENT_START flips it ACTIVE and closes the pause.
            await client.query(
                `UPDATE bookings SET status = 'SCHEDULED'
                 WHERE booking_id = $1 AND EXISTS (
                     SELECT 1 FROM booking_staff_assignments
                     WHERE booking_id = $1 AND status = 'SCHEDULED' AND shift_slot_id IS NULL)`,
                [booking_id]
            );
        } else if (bookingRow.assigned_staff_id === assignment.staff_profile_id) {
            // The "current staff" pointer named the person just logged out — move it
            // to whoever is still on the booking (latest-started first).
            await client.query(
                `UPDATE bookings SET assigned_staff_id = (
                     SELECT staff_profile_id FROM booking_staff_assignments
                     WHERE booking_id = $1 AND status = 'ACTIVE' AND shift_slot_id IS NULL
                     ORDER BY service_start_date DESC LIMIT 1)
                 WHERE booking_id = $1`,
                [booking_id]
            );
        }

        // Closing the outgoing staff's assignment is what completes a swap. If the swap had
        // forced this booking to manual invoicing, put it back to automatic now that one
        // staff member is left (see services/invoicingMode.js for the exact conditions).
        const invoicingRestored = await restoreAutoInvoicingIfSwapResolved(client, booking_id);

        // Same transaction as the close itself — see the header. An empty list is
        // what the UI sends when both ends were already decided (e.g. by a
        // backdated swap), so there's nothing to settle.
        let settled = [];
        if (Array.isArray(settlement_days) && settlement_days.length > 0) {
            settled = await settleAssignmentDays(client, {
                booking_id,
                assignment: { ...assignment, service_end_date: closeDateStr },
                settlement_days,
                user: req.user,
            });
        }

        await client.query('COMMIT');

        try {
            const actorName = await getActorName(req.user.user_id);
            await logActivity({
                actorUserId: req.user.user_id,
                actorName,
                actorRole: extractActorRole(req.user.role),
                actionType: 'STAFF_ASSIGNMENT_ENDED',
                entityType: 'BOOKING',
                entityId: booking_id,
                details: {
                    booking_id, assignment_id, staff_profile_id: assignment.staff_profile_id,
                    out_time: closeDateStr, settled_days: settled,
                    reversed_after_end: afterEnd, paused_from: pausedFrom,
                    invoicing_mode_restored: invoicingRestored,
                },
            });
            if (invoicingRestored) {
                await logActivity({
                    actorUserId: req.user.user_id,
                    actorName,
                    actorRole: extractActorRole(req.user.role),
                    actionType: 'INVOICING_MODE_UPDATED',
                    entityType: 'BOOKING',
                    entityId: booking_id,
                    details: { invoicing_mode: 'AUTO', automatic: true, reason: 'Staff swap completed — restored automatic invoicing' },
                });
            }
        } catch (logErr) {
            console.error('Activity log error (non-fatal):', logErr);
        }

        res.status(200).json({
            status: 'success',
            data: { booking_id, assignment_id, service_end_date: closeDateStr, settled, reversed_after_end: afterEnd, paused_from: pausedFrom, invoicing_mode_restored: invoicingRestored },
        });
    } catch (error) {
        await client.query('ROLLBACK');
        if (error.statusCode) {
            return res.status(error.statusCode).json({ status: 'error', message: error.message });
        }
        console.error('closeStaffAssignment error:', error);
        res.status(500).json({ status: 'error', message: 'Failed to close the assignment' });
    } finally {
        client.release();
    }
};

// POST /api/bookings/:booking_id/assignments/:assignment_id/settle-boundary-pay
// body: { settlement_days: [{ service_date, in_time?, out_time?, approve, amount? }] }
// Settles the first/last-day pay of an assignment that has ALREADY ended — a
// scheduled termination or completion runs overnight with nobody there to make the
// call, so those days stay PENDING and the assignment shows as unsettled in
// Allocation History until an admin decides them here. The close-out route above
// covers the case where the admin is present and ends the assignment themselves.
exports.settleAssignmentBoundaryPay = async (req, res) => {
    const { booking_id, assignment_id } = req.params;
    const { settlement_days } = req.body;

    if (!Array.isArray(settlement_days) || settlement_days.length === 0) {
        return res.status(400).json({ status: 'error', message: 'settlement_days is required' });
    }

    const client = await db.pool.connect();
    try {
        await client.query('BEGIN');

        const assignmentRes = await client.query(
            `SELECT assignment_id, staff_profile_id, service_start_date, service_end_date
             FROM booking_staff_assignments
             WHERE assignment_id = $1 AND booking_id = $2
             FOR UPDATE`,
            [assignment_id, booking_id]
        );
        if (assignmentRes.rows.length === 0) {
            await client.query('ROLLBACK');
            return res.status(404).json({ status: 'error', message: 'Assignment not found for this booking' });
        }
        const assignment = assignmentRes.rows[0];

        // While an assignment is still running its last day isn't known, so there is
        // no second boundary to decide — that's the whole reason this is deferred.
        if (!assignment.service_end_date) {
            await client.query('ROLLBACK');
            return res.status(400).json({
                status: 'error',
                message: 'This assignment is still running. Its first and last day are settled together once it ends.'
            });
        }

        const settled = await settleAssignmentDays(client, {
            booking_id, assignment, settlement_days, user: req.user,
        });

        await client.query('COMMIT');

        try {
            const actorName = await getActorName(req.user.user_id);
            await logActivity({
                actorUserId: req.user.user_id,
                actorName,
                actorRole: extractActorRole(req.user.role),
                actionType: 'STAFF_BOUNDARY_PAY_SETTLED',
                entityType: 'BOOKING',
                entityId: booking_id,
                details: { booking_id, assignment_id, staff_profile_id: assignment.staff_profile_id, settled_days: settled },
            });
        } catch (logErr) {
            console.error('Activity log error (non-fatal):', logErr);
        }

        res.status(200).json({ status: 'success', data: { booking_id, assignment_id, settled } });
    } catch (error) {
        await client.query('ROLLBACK');
        if (error.statusCode) {
            return res.status(error.statusCode).json({ status: 'error', message: error.message });
        }
        console.error('settleAssignmentBoundaryPay error:', error);
        res.status(500).json({ status: 'error', message: 'Failed to settle this assignment\'s pay' });
    } finally {
        client.release();
    }
};

// POST /api/bookings/:booking_id/send-staff-profile   body: { staff_profile_id }
// Sends a staff member's profile to this booking's client on WhatsApp — used by the
// swap/assign modal so the client can see who is replacing their current carer before
// (or as) the change takes effect. Mirrors serviceRequestController.sendCandidateProfile,
// but keyed off the booking (works for admin-direct bookings with no service request)
// and deliberately not one-time-only: a client may need the same profile resent.
exports.sendStaffProfileToClient = async (req, res) => {
    const { booking_id } = req.params;
    const { staff_profile_id } = req.body;

    if (!staff_profile_id) {
        return res.status(400).json({ status: 'error', message: 'staff_profile_id is required' });
    }

    try {
        const bookingRes = await db.query(
            `SELECT b.booking_id,
                    COALESCE(NULLIF(CONCAT_WS(' ', NULLIF(cp.honorific, ''), cp.full_name), ''), sr.payer_name) AS client_name,
                    COALESCE(uc.mobile_number, sr.payer_mobile) AS client_mobile,
                    COALESCE(NULLIF(CONCAT_WS(' ', NULLIF(p.honorific, ''), p.full_name), ''), sr.patient_name)     AS patient_name
             FROM bookings b
             LEFT JOIN client_profiles cp ON b.client_id = cp.client_profile_id
             LEFT JOIN users uc ON cp.user_id = uc.user_id
             LEFT JOIN service_requests sr ON b.request_id = sr.request_id
             LEFT JOIN patient_profiles p ON b.patient_id = p.patient_id
             WHERE b.booking_id = $1`,
            [booking_id]
        );
        if (!bookingRes.rows.length) {
            return res.status(404).json({ status: 'error', message: 'Booking not found' });
        }
        const booking = bookingRes.rows[0];
        if (!booking.client_mobile) {
            return res.status(400).json({ status: 'error', message: 'This booking has no client mobile number on file.' });
        }

        const staffRes = await db.query(
            `SELECT staff_profile_id, full_name, designation FROM staff_profiles WHERE staff_profile_id = $1`,
            [staff_profile_id]
        );
        if (!staffRes.rows.length) {
            return res.status(404).json({ status: 'error', message: 'Staff profile not found' });
        }
        const staff = staffRes.rows[0];

        let sendResult;
        try {
            sendResult = await sendCandidateProfile(
                booking.client_mobile,
                booking.client_name || 'there',
                booking.patient_name || 'your patient',
                staff.full_name,
                staff.designation,
                staff.staff_profile_id
            );
        } catch (sendErr) {
            console.error('[sendStaffProfileToClient] WhatsApp send failed:', sendErr.message);
            const metaReason = sendErr.response?.data?.error?.error_data?.details || sendErr.response?.data?.error?.message;
            return res.status(502).json({ status: 'error', message: `WhatsApp send failed${metaReason ? `: ${metaReason}` : ' — the "vcare_candidate_profile" template may not be approved yet.'}` });
        }

        try {
            await logActivity({
                actorUserId: req.user?.user_id,
                actorName: await getActorName(req.user?.user_id).catch(() => 'Admin'),
                actorRole: extractActorRole(req.user?.role),
                actionType: 'CANDIDATE_PROFILE_SENT',
                entityType: 'BOOKING',
                entityId: String(booking_id),
                details: { staff_name: staff.full_name, staff_profile_id, client_name: booking.client_name, client_mobile: booking.client_mobile },
            });
        } catch (logErr) {
            console.error('Activity log failed (send staff profile):', logErr.message);
        }

        // metaWhatsapp carries a global kill switch — report that honestly rather than
        // claiming a send that never left the server.
        const blocked = sendResult?.blocked === true;
        res.status(200).json({
            status: 'success',
            blocked,
            message: blocked
                ? `WhatsApp sending is currently disabled system-wide, so ${staff.full_name}'s profile was NOT delivered to ${booking.client_name || 'the client'}.`
                : `${staff.full_name}'s profile sent to ${booking.client_name || 'the client'} on WhatsApp.`,
        });
    } catch (error) {
        console.error('sendStaffProfileToClient error:', error);
        res.status(500).json({ status: 'error', message: 'Failed to send staff profile' });
    }
};

// GET /api/bookings/:booking_id/swap-history
exports.getSwapHistory = async (req, res) => {
    const { booking_id } = req.params;

    try {
        const result = await db.query(
            `SELECT 
                ss.swap_id,
                ss.swapped_at,
                ss.swap_reason,
                ss.arrival_time,
                ss.billing_gap,
                old_sp.full_name as old_staff_name,
                new_sp.full_name as new_staff_name,
                u.mobile_number as swapped_by_mobile
             FROM staff_swaps ss
             JOIN staff_profiles old_sp ON ss.old_staff_id = old_sp.staff_profile_id
             JOIN staff_profiles new_sp ON ss.new_staff_id = new_sp.staff_profile_id
             JOIN users u ON ss.swapped_by = u.user_id
             WHERE ss.booking_id = $1
             ORDER BY ss.swapped_at DESC`,
            [booking_id]
        );

        res.status(200).json({
            status: 'success',
            count: result.rowCount,
            data: result.rows
        });

    } catch (error) {
        console.error('getSwapHistory error:', error);
        res.status(500).json({ status: 'error', message: 'Failed to fetch swap history' });
    }
};

exports.getClientBookings = async (req, res) => {
    try {
        const { client_id } = req.params;
        
        const result = await db.query(`
            SELECT b.*, 
                   sp.full_name as staff_name,
                   u.mobile_number as staff_mobile,
                   COALESCE((SELECT NULLIF(CONCAT_WS(' ', NULLIF(pph.honorific, ''), pph.full_name), '') FROM patient_profiles pph WHERE pph.patient_id = sr.patient_id), sr.patient_name) AS patient_name,
                   sr.service_type,
                   sr.payer_name,
                   sr.payer_mobile,
                   NULLIF(CONCAT_WS(' ', NULLIF(cp.honorific, ''), cp.full_name), '') AS client_name,
                   uc.mobile_number as client_mobile,
                   NULLIF(CONCAT_WS(' ', NULLIF(pp.honorific, ''), pp.full_name), '') as patient_full_name,
                   pp.age as patient_age,
                   pp.gender as patient_gender
            FROM bookings b
            JOIN staff_profiles sp ON b.assigned_staff_id = sp.staff_profile_id
            JOIN users u ON sp.user_id = u.user_id
            JOIN service_requests sr ON b.request_id = sr.request_id
            LEFT JOIN client_profiles cp ON sr.client_id = cp.client_profile_id
            LEFT JOIN users uc ON cp.user_id = uc.user_id
            LEFT JOIN patient_profiles pp ON b.patient_id = pp.patient_id
            WHERE sr.client_id = $1
            ORDER BY b.created_at DESC
        `, [client_id]);

        res.status(200).json({
            status: 'success',
            data: result.rows
        });
    } catch (error) {
        console.error('Error fetching client bookings:', error);
        res.status(500).json({
            status: 'error',
            message: 'Failed to fetch bookings'
        });
    }
};

exports.getStaffBookings = async (req, res) => {
    try {
        const { staff_id } = req.params;

        const result = await db.query(`
            SELECT b.*,
                   NULLIF(CONCAT_WS(' ', NULLIF(cp.honorific, ''), cp.full_name), '') AS client_name,
                   u.mobile_number as client_mobile,
                   NULLIF(CONCAT_WS(' ', NULLIF(pp.honorific, ''), pp.full_name), '') as patient_name,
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
                   q.daily_rate,
                   q.registration_fee,
                   q.total_amount,
                   q.qty_days as duration_days,
                   st.status as termination_status,
                    st.requested_end_date,
                    st.reason as termination_reason
            FROM bookings b
            JOIN client_profiles cp ON b.client_id = cp.client_profile_id
            JOIN users u ON cp.user_id = u.user_id
            LEFT JOIN patient_profiles pp ON b.patient_id = pp.patient_id
            LEFT JOIN service_requests sr ON b.request_id = sr.request_id
            LEFT JOIN quotations q ON sr.active_quote_id = q.quote_id
            LEFT JOIN service_terminations st ON b.booking_id = st.booking_id
            WHERE b.assigned_staff_id = $1
            ORDER BY b.created_at DESC
        `, [staff_id]);

        res.status(200).json({
            status: 'success',
            count: result.rowCount,
            data: result.rows
        });
    } catch (error) {
        console.error('Error fetching staff bookings:', error);
        res.status(500).json({
            status: 'error',
            message: 'Failed to fetch staff bookings'
        });
    }
}

exports.adminDirectBooking = async (req, res) => {
    const {
        client_profile_id,
        patient_id,
        // new patient fields (used if patient_id is not provided)
        new_patient_full_name,
        new_patient_age,
        new_patient_gender,
        new_patient_relationship_to_client,
        new_patient_medical_condition,
        new_patient_residential_address,
        new_patient_emergency_contact_name,
        new_patient_emergency_contact_number,
        new_patient_honorific,
        // booking fields
        service_type,
        service_model,
        preferred_gender,
        start_date,
        scheduled_end_date,
        daily_rate,
        shift_rate,
        admin_notes,
        // 'REASSIGN' | 'KEEP' — same coordinator-lock choice as proxy service
        // requests (see serviceRequestController.createServiceRequest), only
        // meaningful when this client already has a different coordinator.
        coordinator_action,
        // Registration fee choice: 'INVOICE' | 'WAIVE' | 'PAID_BEFORE' | 'SKIP' (see services/regFeeAdminAction.js)
        registration_action,
        registration_fee_amount,
        registration_reason,
    } = req.body;

    if (!client_profile_id || !service_type || !service_model || !start_date) {
        return res.status(400).json({ message: 'client_profile_id, service_type, service_model, and start_date are required.' });
    }
    if (!patient_id && !new_patient_full_name) {
        return res.status(400).json({ message: 'Either patient_id or new patient details (new_patient_full_name) are required.' });
    }

    // Enforcing mode: a fee choice (invoice / waive / paid before) counts as resolving it.
    if (!registration_action || registration_action === 'SKIP') {
        if (await blockIfRegistrationMissing(req, res, { clientId: client_profile_id, action: 'ADMIN_DIRECT_BOOKING' })) return;
    }

    const dbClient = await db.pool.connect();
    try {
        await dbClient.query('BEGIN');

        // Verify client exists
        const clientCheck = await dbClient.query(
            'SELECT client_profile_id FROM client_profiles WHERE client_profile_id = $1',
            [client_profile_id]
        );
        if (clientCheck.rows.length === 0) {
            await dbClient.query('ROLLBACK');
            return res.status(404).json({ message: 'Client not found.' });
        }

        // Coordinator locking (see requireOwnCoordinatorRecord in
        // middleware/authMiddleware.js): whoever's creating this proxy booking
        // becomes its sole coordinator. Mirrors the exact logic in
        // serviceRequestController.createServiceRequest.
        let coordinatorStaffId = null;
        const callerStaffRes = await dbClient.query(`SELECT id FROM internal_staff WHERE user_id = $1`, [req.user.user_id]);
        const callerStaffId = callerStaffRes.rows[0]?.id || null;

        if (callerStaffId) {
            const clientCoordRes = await dbClient.query(`SELECT coordinator_staff_id FROM client_profiles WHERE client_profile_id = $1`, [client_profile_id]);
            const existingCoordinatorId = clientCoordRes.rows[0]?.coordinator_staff_id || null;

            if (!existingCoordinatorId) {
                await dbClient.query(`UPDATE client_profiles SET coordinator_staff_id = $1 WHERE client_profile_id = $2`, [callerStaffId, client_profile_id]);
                await dbClient.query(`UPDATE patient_profiles SET coordinator_staff_id = $1 WHERE client_id = $2 AND coordinator_staff_id IS NULL`, [callerStaffId, client_profile_id]);
                coordinatorStaffId = callerStaffId;
            } else if (existingCoordinatorId === callerStaffId) {
                coordinatorStaffId = callerStaffId;
            } else if (coordinator_action !== 'REASSIGN' || !(await userHasPermission(req.user, 'SERVICE_REQUEST_REASSIGN_SALESPERSON'))) {
                // The client's salesperson stays; taking over needs the reassign permission.
                coordinatorStaffId = existingCoordinatorId;
            } else {
                await dbClient.query(`UPDATE client_profiles SET coordinator_staff_id = $1 WHERE client_profile_id = $2`, [callerStaffId, client_profile_id]);
                await dbClient.query(`UPDATE patient_profiles SET coordinator_staff_id = $1 WHERE client_id = $2`, [callerStaffId, client_profile_id]);
                coordinatorStaffId = callerStaffId;
            }
        }

        let finalPatientId = patient_id;

        // If no existing patient, create one
        if (!patient_id) {
            // Optional honorific; Mr./Mrs./Miss/Ms. lock the gender, same as the forms.
            const { normalizeHonorific, genderForHonorific, HONORIFICS } = require('../utils/honorific');
            const honorificCheck = normalizeHonorific(new_patient_honorific);
            if (!honorificCheck.valid) {
                await dbClient.query('ROLLBACK');
                return res.status(400).json({ message: `Honorific must be one of: ${HONORIFICS.join(', ')}.` });
            }
            const impliedGender = genderForHonorific(honorificCheck.value);
            if (impliedGender && new_patient_gender && new_patient_gender !== impliedGender) {
                await dbClient.query('ROLLBACK');
                return res.status(400).json({ message: `${honorificCheck.value} does not match the selected gender.` });
            }
            const patientRes = await dbClient.query(
                `INSERT INTO patient_profiles (client_id, full_name, age, gender, relationship_to_client, medical_condition, residential_address, emergency_contact_name, emergency_contact_number, coordinator_staff_id, honorific)
                 VALUES ($1, $2, $3, $4::gender_enum, $5, $6, $7, $8, $9, $10, $11) RETURNING patient_id`,
                [
                    client_profile_id,
                    new_patient_full_name,
                    new_patient_age ? parseInt(new_patient_age) : null,
                    impliedGender || new_patient_gender || null,
                    new_patient_relationship_to_client || null,
                    new_patient_medical_condition || null,
                    new_patient_residential_address || null,
                    new_patient_emergency_contact_name || null,
                    new_patient_emergency_contact_number || null,
                    coordinatorStaffId,
                    honorificCheck.value,
                ]
            );
            finalPatientId = patientRes.rows[0].patient_id;
        } else {
            // Verify patient belongs to this client
            const patientCheck = await dbClient.query(
                'SELECT patient_id FROM patient_profiles WHERE patient_id = $1 AND client_id = $2',
                [patient_id, client_profile_id]
            );
            if (patientCheck.rows.length === 0) {
                await dbClient.query('ROLLBACK');
                return res.status(400).json({ message: 'Patient does not belong to this client.' });
            }
        }

        // SHIFT_BASED bookings have no booking end date — billing is purely
        // shift-count-derived, never date-derived.
        const scheduledEndTime = (service_model === 'SHIFT_BASED')
            ? null
            : (scheduled_end_date ? new Date(scheduled_end_date) : null);
        const parsedDailyRate = daily_rate ? parseFloat(daily_rate) : 0;
        const parsedShiftRate = shift_rate ? parseFloat(shift_rate) : null;

        const bookingRes = await dbClient.query(
            `INSERT INTO bookings (client_id, patient_id, service_type, service_model, start_date, assigned_staff_id, status, preferred_gender, request_id, service_mode, scheduled_end_time, ot_rate, daily_rate, shift_rate, amount_quotated, amount_paid, coordinator_staff_id)
             VALUES ($1, $2, $3, $4::service_model_enum, $5, NULL, 'PENDING', $6::gender_preference_enum, NULL, NULL, $7, 500.00, $8, $9, 0, 0, $10)
             RETURNING booking_id, booking_code`,
            [
                client_profile_id, finalPatientId, service_type,
                service_model, start_date,
                preferred_gender || 'ANY',
                scheduledEndTime,
                parsedDailyRate,
                parsedShiftRate,
                coordinatorStaffId,
            ]
        );
        const { booking_id, booking_code } = bookingRes.rows[0];

        // Settle the registration fee question now, in the same transaction, if staff chose to.
        if (registration_action && registration_action !== 'SKIP') {
            const canWaive = registration_action === 'WAIVE' ? await userHasPermission(req.user, 'CLIENT_WAIVE_REG_FEE') : false;
            const regResult = await applyRegistrationChoice(dbClient, {
                clientId: client_profile_id, action: registration_action,
                amount: registration_fee_amount, reason: registration_reason,
                userId: req.user.user_id, canWaive,
            });
            if (regResult.error) {
                await dbClient.query('ROLLBACK');
                return res.status(400).json({ message: regResult.error });
            }
        }

        await dbClient.query('COMMIT');

        try {
            const actorNameResult = await db.query('SELECT full_name FROM staff_profiles WHERE user_id = $1', [req.user.user_id]);
            const actorName = actorNameResult.rows[0]?.full_name || 'Admin';
            const actorRole = extractActorRole(req.user.role);
            await logActivity({
                actorUserId: req.user.user_id,
                actorName,
                actorRole,
                actionType: 'BOOKING_CREATED',
                entityType: 'BOOKING',
                entityId: String(booking_id),
                details: { booking_id, booking_code, client_profile_id, patient_id: finalPatientId, admin_notes, source: 'ADMIN_DIRECT', registration_action: registration_action || null },
            });
        } catch (logErr) {
            console.error('Activity log failed (adminDirectBooking):', logErr.message);
        }

        // Warn-only for now (services/registrationFeeGuard.js): a booking created straight by an
        // admin has no quotation, so nothing else asks about the registration fee.
        const registrationWarning = await warnIfRegistrationIncomplete(req, { clientId: client_profile_id, action: 'ADMIN_DIRECT_BOOKING' });

        res.status(201).json({
            status: 'success',
            message: 'Booking created successfully.',
            data: { booking_id, booking_code },
            registration_warning: registrationWarning,
        });
    } catch (error) {
        await dbClient.query('ROLLBACK');
        console.error('adminDirectBooking error:', error);
        res.status(500).json({ message: 'Failed to create booking.' });
    } finally {
        dbClient.release();
    }
};

/**
 * @route   DELETE /api/bookings/:booking_id/hard-delete
 * @desc    SUPER_ADMIN-only. Permanently deletes a booking and every record tied to
 *          it (staff assignments, attendance, transactions, client payment
 *          allocations — and the receipt itself if it belongs solely to this
 *          booking, the linked quotation and everything under it including
 *          invoices/rental agreements/deposits). Irreversible. Requires the
 *          caller's own login password as a re-auth confirmation.
 * @body    password (required)
 * @access  Private (SUPER_ADMIN)
 */
exports.hardDeleteBooking = async (req, res) => {
    const { booking_id } = req.params;
    const { password } = req.body || {};

    if (!password) {
        return res.status(400).json({ status: 'error', message: 'Password is required to confirm this action.' });
    }

    const userRes = await db.query('SELECT password_hash FROM users WHERE user_id = $1', [req.user.user_id]);
    const passwordHash = userRes.rows[0]?.password_hash;
    const passwordOk = passwordHash && await bcrypt.compare(password, passwordHash);
    if (!passwordOk) {
        return res.status(401).json({ status: 'error', message: 'Incorrect password.' });
    }

    const client = await db.pool.connect();
    try {
        await client.query('BEGIN');

        const bookingRes = await client.query(
            `SELECT booking_id, booking_code, client_id, service_type, status FROM bookings WHERE booking_id = $1 FOR UPDATE`,
            [booking_id]
        );
        if (bookingRes.rows.length === 0) {
            await client.query('ROLLBACK');
            return res.status(404).json({ status: 'error', message: 'Booking not found' });
        }
        const booking = bookingRes.rows[0];

        // Deletion order below is dictated entirely by FK direction (a row can only
        // be deleted once nothing still RESTRICTs it) — reordering any block here
        // without re-checking migrate.js's FK graph will likely reintroduce a
        // 23503 violation.

        // 1. client_payment_allocations references both booking_payment_tracking
        //    (booking_payment_id) and transactions (transaction_id) — must go before
        //    either. Delete the underlying receipt too if every allocation on it
        //    belongs solely to this booking; otherwise it's shared with another
        //    booking/wallet and only this allocation is removed.
        const recordIdsRes = await client.query(
            `SELECT DISTINCT record_id FROM client_payment_allocations WHERE booking_id = $1`,
            [booking_id]
        );
        for (const { record_id } of recordIdsRes.rows) {
            const sharedRes = await client.query(
                `SELECT 1 FROM client_payment_allocations WHERE record_id = $1 AND booking_id IS DISTINCT FROM $2 LIMIT 1`,
                [record_id, booking_id]
            );
            if (sharedRes.rows.length === 0) {
                await client.query(`DELETE FROM payment_receipts WHERE source_type = 'CLIENT_PAYMENT' AND source_id = $1`, [record_id]);
                await client.query(`DELETE FROM client_payment_records WHERE record_id = $1`, [record_id]);
            }
        }
        await client.query(`DELETE FROM client_payment_allocations WHERE booking_id = $1`, [booking_id]);

        // 2. scheduled_actions references service_terminations (termination_id) —
        //    must go before it, even though scheduled_actions would otherwise just
        //    cascade from the final bookings delete.
        await client.query(`DELETE FROM scheduled_actions WHERE booking_id = $1`, [booking_id]);

        // 3. booking_daily_invoices and staff_daily_attendance both reference
        //    booking_staff_assignments (assignment_id), booking_shift_slots
        //    (shift_slot_id), and shift_reschedules (reschedule_id) — must go
        //    before all three.
        await client.query(`DELETE FROM booking_daily_invoices WHERE booking_id = $1`, [booking_id]);
        await client.query(`DELETE FROM staff_daily_attendance WHERE booking_id = $1`, [booking_id]);
        await client.query(`DELETE FROM booking_day_drafts WHERE booking_id = $1`, [booking_id]);

        // 4. Now safe: nothing left references service_terminations.
        await client.query(`DELETE FROM service_terminations WHERE booking_id = $1`, [booking_id]);
        await client.query(`DELETE FROM staff_swaps WHERE booking_id = $1`, [booking_id]);
        await client.query(`DELETE FROM client_alerts WHERE booking_id = $1`, [booking_id]);

        // 5. shift_reschedules and booking_staff_assignments reference each other
        //    (assignment_id / reschedule_id, both nullable) — null both sides first,
        //    then shift_reschedules (also references booking_shift_slots, NOT NULL)
        //    can be deleted safely ahead of booking_staff_assignments.
        await client.query(`UPDATE booking_staff_assignments SET reschedule_id = NULL WHERE booking_id = $1`, [booking_id]);
        await client.query(`DELETE FROM shift_reschedules WHERE booking_id = $1`, [booking_id]);

        // 6. Now safe: client_payment_allocations, staff_daily_attendance and
        //    shift_reschedules (the only referencers) are gone.
        await client.query(`DELETE FROM booking_payment_tracking WHERE booking_id = $1`, [booking_id]);
        await client.query(`DELETE FROM booking_staff_assignments WHERE booking_id = $1`, [booking_id]);
        // client_notes.booking_id and staff_reviews.booking_id are ON DELETE SET
        // NULL — they survive automatically, no action needed here.

        // 7. Quotation tree — full teardown including invoices, rental agreements
        //    and deposits, per admin's explicit request, NOT just an unlink.
        //    invoices.rental_agreement_id references rental_agreements, so invoices
        //    must be deleted first; deposits/invoices both reference transactions,
        //    so transactions for this quote can't go until both are gone.
        const quoteIdsRes = await client.query(`SELECT quote_id FROM quotations WHERE booking_id = $1`, [booking_id]);
        const deletedQuoteIds = [];
        let walletSettlement = { net: 0, action: 'NONE' };
        for (const { quote_id } of quoteIdsRes.rows) {
            deletedQuoteIds.push(quote_id);
            // Clear the sibling SERVICE/PRODUCT quote's back-pointer without touching the sibling itself.
            await client.query(`UPDATE quotations SET linked_quote_id = NULL WHERE linked_quote_id = $1`, [quote_id]);
            await client.query(`UPDATE service_requests SET active_quote_id = NULL WHERE active_quote_id = $1`, [quote_id]);
            await client.query(`DELETE FROM invoices WHERE quote_id = $1`, [quote_id]); // cascades invoice_payments
            await client.query(`DELETE FROM rental_agreements WHERE quote_id = $1`, [quote_id]); // cascades deposits
            await client.query(`DELETE FROM deposits WHERE quote_id = $1`, [quote_id]); // standalone deposits (no rental_agreement_id)
        }

        // 8. transactions: an earmark is a reservation against a future use of this
        //    booking, not a transaction that belongs to it — unlink rather than
        //    delete. Now safe for both booking_id and quote_id scoped rows (deposits/
        //    invoices referencing them are gone); payment_tracking references
        //    transactions too, so this must precede step 9.
        //    The stored wallet balance is NOT derived from these rows — it only moves
        //    when money moves — so erasing them without settling would leave the wallet
        //    holding (or missing) money that no ledger entry explains. Settle first:
        //    unused prepayment is carried over as an explicit WALLET_ADJUSTMENT credit,
        //    and money this booking drew from the wallet goes back into it.
        const doomedTxRes = await client.query(
            `SELECT category::text AS category, transaction_type, payment_method, amount, notes
             FROM transactions
             WHERE client_id = $1 AND (booking_id = $2 OR quote_id = ANY($3::uuid[]))`,
            [booking.client_id, booking_id, deletedQuoteIds]
        );
        walletSettlement = await settleWalletForDeletedTransactions(client, {
            client_id: booking.client_id,
            rows: doomedTxRes.rows,
            bookingCode: booking.booking_code,
        });

        await client.query(`UPDATE transactions SET earmarked_booking_id = NULL WHERE earmarked_booking_id = $1`, [booking_id]);
        await client.query(`DELETE FROM transactions WHERE booking_id = $1`, [booking_id]);
        for (const quote_id of deletedQuoteIds) {
            await client.query(`DELETE FROM transactions WHERE quote_id = $1`, [quote_id]);
        }

        // 9. payment_tracking/booking_payment_tracking are referenced by
        //    transactions.payment_tracking_id — now safe. payment_slips has no
        //    inbound references.
        for (const quote_id of deletedQuoteIds) {
            await client.query(`DELETE FROM payment_tracking WHERE quote_id = $1`, [quote_id]);
            await client.query(`DELETE FROM payment_slips WHERE quote_id = $1`, [quote_id]);
        }

        // 10. quotations — safe now that invoices/deposits/payment_tracking/
        //     transactions/linked_quote_id/active_quote_id are all cleared.
        //     Cascades quote_line_items.
        for (const quote_id of deletedQuoteIds) {
            await client.query(`DELETE FROM quotations WHERE quote_id = $1`, [quote_id]);
        }

        // 11. Final delete — cascades booking_pauses, booking_salesperson_assignments,
        //     booking_shift_patterns (→ booking_shift_slots), booking_hospitalizations.
        await client.query(`DELETE FROM bookings WHERE booking_id = $1`, [booking_id]);

        await client.query('COMMIT');

        try {
            const actorRole = extractActorRole(req.user.role);
            await logActivity({
                actorUserId: req.user.user_id,
                actorRole,
                actionType: 'BOOKING_HARD_DELETE',
                entityType: 'BOOKING',
                entityId: String(booking_id),
                details: {
                    booking_id,
                    client_id: booking.client_id,
                    service_type: booking.service_type,
                    status: booking.status,
                    deleted_quote_ids: deletedQuoteIds,
                    wallet_settlement: walletSettlement,
                },
            });
        } catch (logErr) {
            console.error('Activity log failed (hardDeleteBooking):', logErr.message);
        }

        res.status(200).json({ status: 'success', message: 'Booking and all related records permanently deleted.' });
    } catch (error) {
        await client.query('ROLLBACK');
        console.error('hardDeleteBooking error:', error);
        res.status(500).json({ status: 'error', message: 'Failed to delete booking.' });
    } finally {
        client.release();
    }
};

/**
 * @route   GET /api/bookings/:booking_id/start-date/preview?new_start_date=YYYY-MM-DD
 * @desc    Read-only: what moving a SHIFT_BASED booking's start date earlier would change,
 *          and anything that blocks it. See services/bookingStartDate.js.
 * @access  Private (BOOKING_CHANGE_START_DATE)
 */
exports.previewStartDate = async (req, res) => {
    try {
        const data = await previewStartDateChange(db, {
            booking_id: req.params.booking_id,
            new_start_date: req.query.new_start_date,
        });
        res.status(200).json({ status: 'success', data });
    } catch (error) {
        if (error.statusCode) return res.status(error.statusCode).json({ status: 'error', message: error.message });
        console.error('previewStartDate error:', error);
        res.status(500).json({ status: 'error', message: 'Failed to check the start date change' });
    }
};

/**
 * @route   PATCH /api/bookings/:booking_id/start-date
 * @desc    Moves a SHIFT_BASED or LIVE_IN booking's start date earlier (booking, first pattern
 *          and first assignments move together). Creates no salary or attendance. For LIVE_IN
 *          each added service day gets a pending invoice row, and the admin may invoice some
 *          of them in the same transaction via `added_days`.
 * @access  Private (BOOKING_CHANGE_START_DATE; + BOOKING_CONFIRM_DAILY_INVOICE to invoice days)
 * @body    new_start_date, expected_old_start_date, reason, added_days? (LIVE_IN)
 */
exports.changeStartDate = async (req, res) => {
    const { booking_id } = req.params;
    const { new_start_date, expected_old_start_date, reason } = req.body || {};
    // LIVE_IN only. Optional per-day choice for the added service days:
    //   [{ service_date, invoice: boolean, amount? }]
    // invoice=true bills that day now (through the normal day-invoice path); anything else
    // is left as a pending day to decide on the care timeline. Omit it to leave all pending.
    const addedDays = req.body?.added_days;

    if (!reason || reason.trim().length < 3) {
        return res.status(400).json({ status: 'error', message: 'A reason is required' });
    }
    if (!expected_old_start_date) {
        return res.status(400).json({ status: 'error', message: 'expected_old_start_date is required' });
    }
    if (addedDays !== undefined && !Array.isArray(addedDays)) {
        return res.status(400).json({ status: 'error', message: 'added_days must be a list' });
    }
    const invoiceNow = (addedDays || []).filter((d) => d && d.invoice === true);
    if (invoiceNow.length > 0 && !(await userHasPermission(req.user, 'BOOKING_CONFIRM_DAILY_INVOICE'))) {
        return res.status(403).json({ status: 'error', message: 'You need the BOOKING_CONFIRM_DAILY_INVOICE permission to invoice the added days.' });
    }

    const client = await db.pool.connect();
    const invoicedDays = [];
    try {
        await client.query('BEGIN');
        const result = await applyStartDateChange(client, { booking_id, new_start_date, expected_old_start_date });

        if (addedDays !== undefined) {
            if (result.booking.service_model !== 'LIVE_IN') {
                throw Object.assign(new Error('Invoicing the added days applies to live-in bookings only.'), { statusCode: 400 });
            }
            // The list must name exactly the added service days — no extras, no repeats.
            const expected = result.added_days_detail.filter((d) => d.is_service_day).map((d) => d.service_date);
            const sent = addedDays.map((d) => String(d?.service_date || '').slice(0, 10));
            if (new Set(sent).size !== sent.length || sent.length !== expected.length || !expected.every((d) => sent.includes(d))) {
                throw Object.assign(new Error('added_days must list each added service day exactly once.'), { statusCode: 400 });
            }

            const actorName = await getActorName(req.user?.user_id);
            // Oldest first, so the client's wallet is applied in date order.
            const ordered = invoiceNow
                .map((d) => ({ service_date: String(d.service_date).slice(0, 10), amount: d.amount }))
                .sort((a, b) => a.service_date.localeCompare(b.service_date));
            for (const day of ordered) {
                const amount = day.amount === undefined || day.amount === null || day.amount === ''
                    ? result.booking.daily_rate
                    : Number(day.amount);
                const { finalAmount } = await applyInvoiceDecision(client, {
                    booking_id, service_date: day.service_date, approve: true, amount,
                    deciderUserId: req.user?.user_id, deciderName: actorName,
                });
                invoicedDays.push({ service_date: day.service_date, amount: finalAmount });
            }
        }

        await client.query('COMMIT');

        const actorName = await getActorName(req.user?.user_id);
        for (const d of invoicedDays) {
            logActivity({
                actorUserId: req.user?.user_id,
                actorName,
                actorRole: extractActorRole(req.user?.role),
                actionType: 'DAILY_INVOICE_CONFIRMED',
                entityType: 'BOOKING',
                entityId: String(booking_id),
                details: { service_date: d.service_date, amount: d.amount, shift_slot_id: null, via: 'START_DATE_CORRECTION' },
            }).catch((err) => console.error('Activity log failed (changeStartDate invoice):', err.message));
        }
        logActivity({
            actorUserId: req.user?.user_id,
            actorName,
            actorRole: extractActorRole(req.user?.role),
            actionType: 'BOOKING_START_DATE_CHANGED',
            entityType: 'BOOKING',
            entityId: String(booking_id),
            details: {
                booking_id,
                booking_code: result.booking.booking_code,
                from: result.booking.current_start_date,
                to: new_start_date,
                reason: reason.trim(),
                patterns_moved: result.changes.patterns.map((p) => p.pattern_id),
                assignments_moved: result.changes.assignments.map((a) => ({ assignment_id: a.assignment_id, staff_code: a.staff_code })),
                days_added: result.days_added,
                days_left_pending: (result.seeded_dates || []).filter((d) => !invoicedDays.some((i) => i.service_date === d)),
                days_invoiced: invoicedDays,
            },
        }).catch((err) => console.error('Activity log failed (changeStartDate):', err.message));

        const pendingCount = (result.seeded_dates || []).length - invoicedDays.length;
        const message = result.booking.service_model === 'LIVE_IN'
            ? `Start date moved to ${new_start_date}. ${invoicedDays.length} day(s) invoiced now, ${Math.max(pendingCount, 0)} left to decide on the care timeline. Staff pay for the added days is decided on the care timeline.`
            : `Start date moved to ${new_start_date}. Confirm the ${result.days_added.length} added day(s) from the care timeline.`;

        res.status(200).json({
            status: 'success',
            message,
            data: { start_date: new_start_date, days_added: result.days_added, days_invoiced: invoicedDays },
        });
    } catch (error) {
        await client.query('ROLLBACK');
        if (error.statusCode) return res.status(error.statusCode).json({ status: 'error', message: error.message });
        console.error('changeStartDate error:', error);
        res.status(500).json({ status: 'error', message: 'Failed to change the start date' });
    } finally {
        client.release();
    }
};

/**
 * @route   POST /api/bookings/:booking_id/handoff-move/preview
 * @desc    Read-only: what moving a LIVE_IN swap (handoff) to another day would do to
 *          staff pay, and anything that blocks it. See services/handoffMove.js.
 * @access  Private (BOOKING_MOVE_HANDOFF)
 * @body    incoming_assignment_id, new_date, new_time?, handoff_pay? { outgoing, incoming }
 */
exports.previewHandoffMove = async (req, res) => {
    try {
        const { incoming_assignment_id, new_date, new_time, handoff_pay } = req.body || {};
        const data = await previewHandoffMove(db, {
            booking_id: req.params.booking_id, incoming_assignment_id, new_date, new_time, handoff_pay,
        });
        res.status(200).json({ status: 'success', data });
    } catch (error) {
        if (error.statusCode) return res.status(error.statusCode).json({ status: 'error', message: error.message });
        console.error('previewHandoffMove error:', error);
        res.status(500).json({ status: 'error', message: 'Failed to check the swap move' });
    }
};

/**
 * @route   POST /api/bookings/:booking_id/handoff-move
 * @desc    Moves a LIVE_IN swap to another day: re-dates both assignments, sets the handoff
 *          times and re-settles staff pay for every day in between, in one transaction.
 *          Client invoices are not touched.
 * @access  Private (BOOKING_MOVE_HANDOFF)
 * @body    incoming_assignment_id, new_date, new_time?, handoff_pay?, expected_old_date, reason
 */
exports.moveHandoff = async (req, res) => {
    const { booking_id } = req.params;
    const { incoming_assignment_id, new_date, new_time, handoff_pay, expected_old_date, reason } = req.body || {};
    if (!reason || reason.trim().length < 3) {
        return res.status(400).json({ status: 'error', message: 'A reason is required' });
    }
    if (!expected_old_date) {
        return res.status(400).json({ status: 'error', message: 'expected_old_date is required' });
    }

    const client = await db.pool.connect();
    try {
        const actorName = await getActorName(req.user?.user_id);
        await client.query('BEGIN');
        const result = await applyHandoffMove(client, {
            booking_id, incoming_assignment_id, new_date, new_time, handoff_pay, expected_old_date,
            reason: reason.trim(), deciderUserId: req.user?.user_id, deciderName: actorName,
        });
        await client.query('COMMIT');

        const { outgoing, incoming, old_date, new_time: time } = result.handoff;
        logActivity({
            actorUserId: req.user?.user_id,
            actorName,
            actorRole: extractActorRole(req.user?.role),
            actionType: 'STAFF_HANDOFF_MOVED',
            entityType: 'BOOKING',
            entityId: String(booking_id),
            details: {
                booking_id,
                booking_code: result.booking.booking_code,
                outgoing: { assignment_id: outgoing.assignment_id, staff_code: outgoing.staff_code, name: outgoing.name },
                incoming: { assignment_id: incoming.assignment_id, staff_code: incoming.staff_code, name: incoming.name },
                from: old_date,
                to: new_date,
                handoff_time: time,
                handoff_pay: result.handoff_pay,
                reason: reason.trim(),
                staff_totals: result.staff_totals,
                days: result.applied,
            },
        }).catch((err) => console.error('Activity log failed (moveHandoff):', err.message));

        res.status(200).json({
            status: 'success',
            message: `Swap moved from ${old_date} to ${new_date}. ${outgoing.name} → ${incoming.name} at ${time}.`,
            data: { from: old_date, to: new_date, staff_totals: result.staff_totals },
        });
    } catch (error) {
        await client.query('ROLLBACK');
        if (error.statusCode) return res.status(error.statusCode).json({ status: 'error', message: error.message });
        console.error('moveHandoff error:', error);
        res.status(500).json({ status: 'error', message: 'Failed to move the swap' });
    } finally {
        client.release();
    }
};

/**
 * @route   GET /api/bookings/:booking_id/scheduled-start/preview?new_start_date=YYYY-MM-DD&new_end_date=YYYY-MM-DD
 * @desc    Read-only: what moving the start date of a booking that has not started yet
 *          (PENDING, staff still SCHEDULED) would change, and anything that blocks it.
 *          See services/bookingScheduledStart.js.
 * @access  Private (BOOKING_CHANGE_SCHEDULED_START)
 */
exports.previewScheduledStart = async (req, res) => {
    try {
        const data = await previewScheduledStartChange(db, {
            booking_id: req.params.booking_id,
            new_start_date: req.query.new_start_date,
            new_end_date: req.query.new_end_date || undefined,
        });
        res.status(200).json({ status: 'success', data });
    } catch (error) {
        if (error.statusCode) return res.status(error.statusCode).json({ status: 'error', message: error.message });
        console.error('previewScheduledStart error:', error);
        res.status(500).json({ status: 'error', message: 'Failed to check the start date change' });
    }
};

/**
 * @route   PATCH /api/bookings/:booking_id/scheduled-start
 * @desc    Moves the start date (and, for LIVE_IN, the planned end) of a booking that has
 *          not started yet, earlier or later, to today or a future day. Moves no money.
 *          If the new date is today the staff start straight away.
 * @access  Private (BOOKING_CHANGE_SCHEDULED_START)
 * @body    new_start_date, new_end_date? (LIVE_IN), expected_old_start_date, reason, notify? (default true)
 */
exports.changeScheduledStart = async (req, res) => {
    const { booking_id } = req.params;
    const { new_start_date, new_end_date, expected_old_start_date, reason } = req.body || {};
    const notify = req.body?.notify !== false;

    if (!reason || reason.trim().length < 3) {
        return res.status(400).json({ status: 'error', message: 'A reason is required' });
    }
    if (!expected_old_start_date) {
        return res.status(400).json({ status: 'error', message: 'expected_old_start_date is required' });
    }

    const actorName = await getActorName(req.user?.user_id);
    const actor = { user_id: req.user?.user_id || null, name: actorName, role: extractActorRole(req.user?.role) };

    const client = await db.pool.connect();
    let result;
    try {
        await client.query('BEGIN');
        result = await applyScheduledStartChange(client, {
            booking_id, new_start_date, new_end_date: new_end_date || undefined, expected_old_start_date, actor,
        });
        await client.query('COMMIT');
    } catch (error) {
        await client.query('ROLLBACK');
        if (error.statusCode) return res.status(error.statusCode).json({ status: 'error', message: error.message });
        console.error('changeScheduledStart error:', error);
        return res.status(500).json({ status: 'error', message: 'Failed to change the start date' });
    } finally {
        client.release();
    }

    for (const fn of result.notifies) {
        fn().catch((e) => console.error('changeScheduledStart notify error:', e.message));
    }

    const end = result.changes.booking_end_date;
    logActivity({
        actorUserId: req.user?.user_id,
        actorName,
        actorRole: actor.role,
        actionType: 'BOOKING_START_DATE_RESCHEDULED',
        entityType: 'BOOKING',
        entityId: String(booking_id),
        details: {
            booking_id,
            booking_code: result.booking.booking_code,
            from: result.booking.current_start_date,
            to: new_start_date,
            end_from: end ? end.from : null,
            end_to: end ? end.to : null,
            reason: reason.trim(),
            started_now: result.started_now,
            patterns_moved: result.changes.patterns.map((p) => p.pattern_id),
            assignments_moved: result.changes.assignments.map((a) => ({ assignment_id: a.assignment_id, staff_code: a.staff_code })),
            notified: notify,
        },
    }).catch((err) => console.error('Activity log failed (changeScheduledStart):', err.message));

    // Tell the client and the staff the new date (fire-and-forget, after COMMIT).
    if (notify) {
        (async () => {
            try {
                const label = (iso) => new Date(`${iso}T00:00:00`).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' });
                const newLabel = label(new_start_date);
                const endText = end ? ` until ${label(end.to)}` : '';
                const clientRes = await db.query(
                    `SELECT cp.full_name, u.mobile_number
                     FROM bookings b
                     JOIN client_profiles cp ON b.client_id = cp.client_profile_id
                     JOIN users u ON cp.user_id = u.user_id
                     WHERE b.booking_id = $1`,
                    [booking_id]
                );
                const c = clientRes.rows[0];
                const sends = [];
                if (c?.mobile_number) {
                    sends.push(sendSms(c.mobile_number,
                        `Hi ${c.full_name}, the start date of your booking ${result.booking.booking_code} has been changed to ${newLabel}${endText}. If this is not right, please contact us. - VCare Nursing`,
                        'booking_start_date_changed'));
                }
                const movedAssignmentIds = result.changes.assignments.map((a) => a.assignment_id);
                if (movedAssignmentIds.length) {
                    const staffRes = await db.query(
                        `SELECT DISTINCT sp.full_name, u.mobile_number
                         FROM booking_staff_assignments bsa
                         JOIN staff_profiles sp ON sp.staff_profile_id = bsa.staff_profile_id
                         JOIN users u ON u.user_id = sp.user_id
                         WHERE bsa.assignment_id = ANY($1::uuid[])`,
                        [movedAssignmentIds]
                    );
                    for (const s of staffRes.rows) {
                        if (!s.mobile_number) continue;
                        sends.push(sendSms(s.mobile_number,
                            `Hi ${s.full_name}, the start date of your assignment ${result.booking.booking_code} has been changed to ${newLabel}. Log in to the staff portal for details. - VCare Nursing`,
                            'booking_start_date_changed'));
                    }
                }
                const results = await Promise.allSettled(sends);
                results.forEach((r) => { if (r.status === 'rejected') console.error('[StartDateChanged] SMS failed:', r.reason?.message); });
            } catch (e) {
                console.error('[StartDateChanged] Notification error:', e.message);
            }
        })();
    }

    const message = result.started_now
        ? `Start date moved to ${new_start_date} (today). The staff have started and the booking is now Active.`
        : `Start date moved to ${new_start_date}.${end ? ` Planned end is now ${end.to}.` : ''}`;
    res.status(200).json({
        status: 'success',
        message,
        data: { start_date: new_start_date, end_date: end ? end.to : result.booking.current_end_date, started_now: result.started_now },
    });
};

// Internal helpers reused by dailyDraftController.js's day-draft confirm flow —
// not HTTP handlers themselves, see the doc comments above each for contract details.
exports._internal = {
    applyInvoiceDecision,
    applyWaiveDecision,
    getActorName,
    // Used by the scheduled "swap with no replacement" executor (services/scheduledActions.js).
    enterPauseInTxn,
    reverseDaysAfterAssignmentEnd,
};
/**
 * @route   POST /api/bookings/:booking_id/logout-correction/preview
 * @desc    Read-only: what moving a swapped-out LIVE_IN staff member's log-out date would do
 *          to staff pay and client charges. See services/logoutDateCorrection.js.
 * @access  Private (BOOKING_CORRECT_LOGOUT)
 * @body    assignment_id, new_date?, new_time?, choices? { date: { outgoing_pay, ... } }
 */
exports.previewLogoutCorrection = async (req, res) => {
    try {
        const { assignment_id, new_date, new_time, choices } = req.body || {};
        const data = await previewLogoutCorrection(db, {
            booking_id: req.params.booking_id, assignment_id, new_date, new_time, choices,
        });
        res.status(200).json({ status: 'success', data });
    } catch (error) {
        if (error.statusCode) return res.status(error.statusCode).json({ status: 'error', message: error.message });
        console.error('previewLogoutCorrection error:', error);
        res.status(500).json({ status: 'error', message: 'Failed to check the log-out correction' });
    }
};

/**
 * @route   POST /api/bookings/:booking_id/logout-correction
 * @desc    Moves the log-out date, pays/reverses staff and adds/cancels the additional client
 *          charges, in one transaction.
 * @access  Private (BOOKING_CORRECT_LOGOUT)
 * @body    assignment_id, new_date, new_time?, choices?, expected_current_date, expected_totals, reason
 */
exports.correctLogoutDate = async (req, res) => {
    const { booking_id } = req.params;
    const { assignment_id, new_date, new_time, choices, expected_current_date, expected_totals, reason } = req.body || {};
    if (!reason || reason.trim().length < 3) {
        return res.status(400).json({ status: 'error', message: 'A reason is required' });
    }
    if (!new_date || !expected_current_date || !expected_totals) {
        return res.status(400).json({ status: 'error', message: 'new_date, expected_current_date and expected_totals are required' });
    }

    const client = await db.pool.connect();
    try {
        const actorName = await getActorName(req.user?.user_id);
        await client.query('BEGIN');
        const result = await applyLogoutCorrection(client, {
            booking_id, assignment_id, new_date, new_time, choices, expected_current_date, expected_totals,
            reason: reason.trim(), deciderUserId: req.user?.user_id, deciderName: actorName,
        });
        await client.query('COMMIT');

        const { outgoing, incoming, current_date, totals } = result;
        logActivity({
            actorUserId: req.user?.user_id,
            actorName,
            actorRole: extractActorRole(req.user?.role),
            actionType: 'STAFF_LOGOUT_CORRECTED',
            entityType: 'BOOKING',
            entityId: String(booking_id),
            details: {
                booking_id,
                booking_code: result.booking.booking_code,
                outgoing: { assignment_id: outgoing.assignment_id, staff_code: outgoing.staff_code, name: outgoing.name },
                incoming: { assignment_id: incoming.assignment_id, staff_code: incoming.staff_code, name: incoming.name },
                from: current_date,
                to: result.new_date,
                reason: reason.trim(),
                totals,
                days: result.days.map((d) => ({
                    service_date: d.service_date,
                    outgoing: { action: d.outgoing.action, delta: d.outgoing.delta },
                    incoming: { action: d.incoming.action, delta: d.incoming.delta },
                    charge: { action: d.charge.action, delta: d.charge.delta },
                })),
            },
        }).catch((err) => console.error('Activity log failed (correctLogoutDate):', err.message));

        res.status(200).json({
            status: 'success',
            message: `Log-out for ${outgoing.name} is now ${result.new_date}.`,
            data: { from: current_date, to: result.new_date, totals },
        });
    } catch (error) {
        await client.query('ROLLBACK');
        if (error.statusCode) return res.status(error.statusCode).json({ status: 'error', message: error.message });
        console.error('correctLogoutDate error:', error);
        res.status(500).json({ status: 'error', message: 'Failed to correct the log-out date' });
    } finally {
        client.release();
    }
};
