// controllers/dailyAttendanceController.js
const bcrypt = require('bcrypt');
const db = require('../config/db');
const { creditStaffSalary, reverseStaffSalary, reverseServiceInvoice, cancelUnpaidServiceInvoice, bookingOwingNow, releaseCancelledDaySurplus } = require('../services/billingService');
const { reconcileBookingDays, releaseDay, paidOnDay } = require('../services/dayAllocation');
const { maybeAutoCompleteVisitingBooking } = require('../services/visitingBookings');
const { correctInvoiceAmount, correctSalaryAmount, getCorrectionsForBooking } = require('../services/amountCorrections');
const { dayCorrectionJoin, dayCorrectionColumns } = require('../utils/editedAmount');
const { logActivity } = require('../utils/activityLogger');
const { normalizeClockTime } = require('../utils/clockTime');
const { reopenSalaryDay, reopenInvoiceDay } = require('../services/reopenDecisions');

async function getDeciderName(userId) {
    const result = await db.query('SELECT full_name FROM staff_profiles WHERE user_id = $1', [userId]);
    return result.rows[0]?.full_name || 'Admin';
}

/**
 * @route   GET /api/bookings/:booking_id/attendance
 * @desc    List staff_daily_attendance rows for a booking (for the day-detail UI)
 * @access  Private (SUPER_ADMIN, COORDINATOR, ACCOUNTS)
 */
exports.getBookingAttendance = async (req, res) => {
    const { booking_id } = req.params;

    try {
        const result = await db.query(
            `SELECT
                a.attendance_id,
                a.booking_id,
                a.assignment_id,
                a.staff_profile_id,
                a.service_date::text as service_date,
                a.in_time,
                a.out_time,
                a.hours_served,
                a.entry_mode,
                a.attendance_status,
                a.leave_request_id,
                a.salary_status,
                a.salary_amount,
                a.salary_transaction_id,
                a.decided_by_name,
                a.decided_at,
                a.notes,
                a.shift_slot_id,
                a.reschedule_id,
                a.revoke_reason,
                a.revoked_by_name,
                a.revoked_at,
                a.corrected_at,
                ${dayCorrectionColumns('corr')},
                ss.shift_number,
                ss.label as shift_label,
                ss.duration_hours as shift_duration_hours,
                bsa.assigned_hours,
                bsa.service_start_date as assignment_start_date,
                bsa.service_end_date as assignment_end_date,
                sp.full_name as staff_name
             FROM staff_daily_attendance a
             JOIN staff_profiles sp ON a.staff_profile_id = sp.staff_profile_id
             LEFT JOIN booking_shift_slots ss ON a.shift_slot_id = ss.shift_slot_id
             LEFT JOIN booking_staff_assignments bsa ON a.assignment_id = bsa.assignment_id
             ${dayCorrectionJoin('a.attendance_id', 'attendance_id', 'corr')}
             WHERE a.booking_id = $1
             ORDER BY a.service_date DESC`,
            [booking_id]
        );

        res.status(200).json({ status: 'success', data: result.rows });
    } catch (error) {
        console.error('Get booking attendance error:', error);
        res.status(500).json({ status: 'error', message: 'Failed to fetch attendance' });
    }
};

/**
 * @route   GET /api/bookings/:booking_id/attendance/history
 * @desc    Audit trail of attendance/salary changes for a booking (times logged/edited,
 *          absences, salary confirm/skip, day revokes) — read from the shared activity_log.
 * @access  Private (SUPER_ADMIN, COORDINATOR, ACCOUNTS)
 */
const ATTENDANCE_HISTORY_ACTION_TYPES = [
    'ATTENDANCE_RECORDED',
    'STAFF_MARKED_ABSENT',
    'STAFF_ON_LEAVE_MARKED',
    'STAFF_LEFT_WITHOUT_NOTICE',
    'STAFF_SALARY_CONFIRMED',
    'STAFF_SALARY_SKIPPED',
    'DAY_REVOKED',
    'DAILY_INVOICE_CONFIRMED',
    'DAILY_INVOICE_SKIPPED',
    'SHIFT_INVOICE_CONFIRMED',
    'SHIFT_INVOICE_SKIPPED',
    'SHIFT_OCCURRENCE_WAIVED',
    'DAY_CONFIRMED',
    'ATTENDANCE_TIME_EDITED',
    'AMOUNT_CORRECTED',
    'STAFF_SALARY_REOPENED',
    'DAILY_INVOICE_REOPENED',
];

exports.getAttendanceHistory = async (req, res) => {
    const { booking_id } = req.params;

    try {
        const result = await db.query(
            `SELECT log_id, actor_name, actor_role, action_type, details, created_at
             FROM activity_log
             WHERE entity_type = 'BOOKING' AND entity_id = $1 AND action_type = ANY($2::text[])
             ORDER BY created_at DESC`,
            [String(booking_id), ATTENDANCE_HISTORY_ACTION_TYPES]
        );

        res.status(200).json({ status: 'success', data: result.rows });
    } catch (error) {
        console.error('Get attendance history error:', error);
        res.status(500).json({ status: 'error', message: 'Failed to fetch attendance history' });
    }
};

/**
 * Core validation + upsert for logging a staff member's in/out time on a given
 * day/shift. Shared by the single-shot `upsertAttendance` endpoint and the
 * day-draft confirm flow (dailyDraftController.js) — `client` may be either
 * the plain `db` module (no surrounding transaction) or a checked-out
 * transaction client. Throws an Error with `.statusCode` set on validation
 * failure/conflict so callers can translate it to the right HTTP response.
 */
async function applyAttendanceTime(client, { booking_id, assignment_id, service_date, in_time: rawIn, out_time: rawOut, notes, shift_slot_id, reschedule_id }) {
    const in_time = normalizeClockTime(rawIn);
    const out_time = normalizeClockTime(rawOut);
    if (!assignment_id || !service_date || !in_time || !out_time) {
        const err = new Error('assignment_id, service_date, in_time and out_time are required');
        err.statusCode = 400;
        throw err;
    }

    const inDate = new Date(in_time);
    const outDate = new Date(out_time);

    if (Number.isNaN(inDate.getTime()) || Number.isNaN(outDate.getTime()) || outDate <= inDate) {
        const err = new Error('out_time must be a valid timestamp after in_time');
        err.statusCode = 400;
        throw err;
    }

    const hoursServed = (outDate - inDate) / (1000 * 60 * 60);

    const assignmentCheck = await client.query(
        `SELECT assignment_id, staff_profile_id, shift_slot_id FROM booking_staff_assignments
         WHERE assignment_id = $1 AND booking_id = $2`,
        [assignment_id, booking_id]
    );

    if (assignmentCheck.rows.length === 0) {
        const err = new Error('Assignment not found for this booking');
        err.statusCode = 404;
        throw err;
    }

    const assignmentShiftSlotId = assignmentCheck.rows[0].shift_slot_id;

    if (assignmentShiftSlotId) {
        if (!shift_slot_id) {
            const err = new Error('shift_slot_id is required for shift-based attendance');
            err.statusCode = 400;
            throw err;
        }
        if (shift_slot_id !== assignmentShiftSlotId) {
            const err = new Error("shift_slot_id does not match this assignment's shift");
            err.statusCode = 400;
            throw err;
        }
    } else if (shift_slot_id) {
        const err = new Error('This assignment is not shift-based; shift_slot_id must not be provided');
        err.statusCode = 400;
        throw err;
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

    const existing = reschedule_id
        ? await client.query(`SELECT attendance_id, salary_status FROM staff_daily_attendance WHERE reschedule_id = $1`, [reschedule_id])
        : await client.query(
            `SELECT attendance_id, salary_status FROM staff_daily_attendance
             WHERE assignment_id = $1 AND service_date = $2 AND reschedule_id IS NULL`,
            [assignment_id, service_date]
        );

    if (existing.rows.length > 0 && existing.rows[0].salary_status !== 'PENDING') {
        const err = new Error('This day has already been decided and cannot be edited');
        err.statusCode = 409;
        throw err;
    }

    const staffProfileId = assignmentCheck.rows[0].staff_profile_id;

    const result = reschedule_id
        ? await client.query(
            `INSERT INTO staff_daily_attendance (
                booking_id, assignment_id, staff_profile_id, service_date,
                in_time, out_time, hours_served, entry_mode, notes, shift_slot_id, reschedule_id
            ) VALUES ($1, $2, $3, $4, $5, $6, $7, 'MANUAL', $8, $9, $10)
            ON CONFLICT (reschedule_id) WHERE reschedule_id IS NOT NULL
            DO UPDATE SET in_time = EXCLUDED.in_time,
                          out_time = EXCLUDED.out_time,
                          hours_served = EXCLUDED.hours_served,
                          notes = EXCLUDED.notes,
                          updated_at = NOW()
            RETURNING *`,
            [booking_id, assignment_id, staffProfileId, service_date, in_time, out_time, hoursServed.toFixed(2), notes || null, assignmentShiftSlotId, reschedule_id]
        )
        : assignmentShiftSlotId
            ? await client.query(
                `INSERT INTO staff_daily_attendance (
                    booking_id, assignment_id, staff_profile_id, service_date,
                    in_time, out_time, hours_served, entry_mode, notes, shift_slot_id
                ) VALUES ($1, $2, $3, $4, $5, $6, $7, 'MANUAL', $8, $9)
                ON CONFLICT (assignment_id, service_date, shift_slot_id) WHERE shift_slot_id IS NOT NULL
                DO UPDATE SET in_time = EXCLUDED.in_time,
                              out_time = EXCLUDED.out_time,
                              hours_served = EXCLUDED.hours_served,
                              notes = EXCLUDED.notes,
                              updated_at = NOW()
                RETURNING *`,
                [booking_id, assignment_id, staffProfileId, service_date, in_time, out_time, hoursServed.toFixed(2), notes || null, assignmentShiftSlotId]
            )
            : await client.query(
                `INSERT INTO staff_daily_attendance (
                    booking_id, assignment_id, staff_profile_id, service_date,
                    in_time, out_time, hours_served, entry_mode, notes
                ) VALUES ($1, $2, $3, $4, $5, $6, $7, 'MANUAL', $8)
                ON CONFLICT (assignment_id, service_date) WHERE shift_slot_id IS NULL
                DO UPDATE SET in_time = EXCLUDED.in_time,
                              out_time = EXCLUDED.out_time,
                              hours_served = EXCLUDED.hours_served,
                              notes = EXCLUDED.notes,
                              updated_at = NOW()
                RETURNING *`,
                [booking_id, assignment_id, staffProfileId, service_date, in_time, out_time, hoursServed.toFixed(2), notes || null]
            );

    return { attendance: result.rows[0], hoursServed };
}

/**
 * Partial sibling of applyAttendanceTime — accepts just in_time OR just out_time
 * (or both) instead of requiring the full pair in one call. Used wherever only one
 * side of a day is known at write time: a staff swap only has the outgoing staff's
 * out_time and the incoming staff's in_time, each on a different assignment/day, and
 * an admin editing a past/completed swap after the fact may only be filling in one
 * side. Whichever side isn't supplied keeps its existing stored value (if any); hours
 * are only computed once both sides are present. Same statusCode-throwing contract
 * as applyAttendanceTime, and the same "already decided" edit lock.
 */
async function applyPartialAttendanceTime(client, { booking_id, assignment_id, service_date, in_time: rawIn, out_time: rawOut, notes, shift_slot_id, reschedule_id }) {
    const in_time = normalizeClockTime(rawIn);
    const out_time = normalizeClockTime(rawOut);
    if (!assignment_id || !service_date) {
        const err = new Error('assignment_id and service_date are required');
        err.statusCode = 400;
        throw err;
    }
    const hasIn = in_time !== undefined && in_time !== null && in_time !== '';
    const hasOut = out_time !== undefined && out_time !== null && out_time !== '';
    if (!hasIn && !hasOut) {
        const err = new Error('At least one of in_time or out_time is required');
        err.statusCode = 400;
        throw err;
    }

    const assignmentCheck = await client.query(
        `SELECT assignment_id, staff_profile_id, shift_slot_id FROM booking_staff_assignments
         WHERE assignment_id = $1 AND booking_id = $2`,
        [assignment_id, booking_id]
    );
    if (assignmentCheck.rows.length === 0) {
        const err = new Error('Assignment not found for this booking');
        err.statusCode = 404;
        throw err;
    }

    const assignmentShiftSlotId = assignmentCheck.rows[0].shift_slot_id;
    if (assignmentShiftSlotId) {
        if (!shift_slot_id) {
            const err = new Error('shift_slot_id is required for shift-based attendance');
            err.statusCode = 400;
            throw err;
        }
        if (shift_slot_id !== assignmentShiftSlotId) {
            const err = new Error("shift_slot_id does not match this assignment's shift");
            err.statusCode = 400;
            throw err;
        }
    } else if (shift_slot_id) {
        const err = new Error('This assignment is not shift-based; shift_slot_id must not be provided');
        err.statusCode = 400;
        throw err;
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

    const existingRes = reschedule_id
        ? await client.query(`SELECT attendance_id, in_time, out_time, salary_status FROM staff_daily_attendance WHERE reschedule_id = $1`, [reschedule_id])
        : await client.query(
            `SELECT attendance_id, in_time, out_time, salary_status FROM staff_daily_attendance
             WHERE assignment_id = $1 AND service_date = $2 AND reschedule_id IS NULL`,
            [assignment_id, service_date]
        );
    const existing = existingRes.rows[0] || null;

    if (existing && existing.salary_status !== 'PENDING') {
        const err = new Error('This day has already been decided and cannot be edited');
        err.statusCode = 409;
        throw err;
    }

    const mergedIn = hasIn ? in_time : (existing?.in_time ?? null);
    const mergedOut = hasOut ? out_time : (existing?.out_time ?? null);

    let hoursServed = null;
    if (mergedIn && mergedOut) {
        const inDate = new Date(mergedIn);
        const outDate = new Date(mergedOut);
        if (Number.isNaN(inDate.getTime()) || Number.isNaN(outDate.getTime()) || outDate <= inDate) {
            const err = new Error('out_time must be a valid timestamp after in_time');
            err.statusCode = 400;
            throw err;
        }
        hoursServed = ((outDate - inDate) / (1000 * 60 * 60)).toFixed(2);
    }

    const staffProfileId = assignmentCheck.rows[0].staff_profile_id;

    const result = reschedule_id
        ? await client.query(
            `INSERT INTO staff_daily_attendance (
                booking_id, assignment_id, staff_profile_id, service_date,
                in_time, out_time, hours_served, entry_mode, notes, shift_slot_id, reschedule_id
            ) VALUES ($1, $2, $3, $4, $5, $6, $7, 'MANUAL', $8, $9, $10)
            ON CONFLICT (reschedule_id) WHERE reschedule_id IS NOT NULL
            DO UPDATE SET in_time = EXCLUDED.in_time,
                          out_time = EXCLUDED.out_time,
                          hours_served = EXCLUDED.hours_served,
                          notes = COALESCE(EXCLUDED.notes, staff_daily_attendance.notes),
                          updated_at = NOW()
            RETURNING *`,
            [booking_id, assignment_id, staffProfileId, service_date, mergedIn, mergedOut, hoursServed, notes || null, assignmentShiftSlotId, reschedule_id]
        )
        : assignmentShiftSlotId
            ? await client.query(
                `INSERT INTO staff_daily_attendance (
                    booking_id, assignment_id, staff_profile_id, service_date,
                    in_time, out_time, hours_served, entry_mode, notes, shift_slot_id
                ) VALUES ($1, $2, $3, $4, $5, $6, $7, 'MANUAL', $8, $9)
                ON CONFLICT (assignment_id, service_date, shift_slot_id) WHERE shift_slot_id IS NOT NULL
                DO UPDATE SET in_time = EXCLUDED.in_time,
                              out_time = EXCLUDED.out_time,
                              hours_served = EXCLUDED.hours_served,
                              notes = COALESCE(EXCLUDED.notes, staff_daily_attendance.notes),
                              updated_at = NOW()
                RETURNING *`,
                [booking_id, assignment_id, staffProfileId, service_date, mergedIn, mergedOut, hoursServed, notes || null, assignmentShiftSlotId]
            )
            : await client.query(
                `INSERT INTO staff_daily_attendance (
                    booking_id, assignment_id, staff_profile_id, service_date,
                    in_time, out_time, hours_served, entry_mode, notes
                ) VALUES ($1, $2, $3, $4, $5, $6, $7, 'MANUAL', $8)
                ON CONFLICT (assignment_id, service_date) WHERE shift_slot_id IS NULL
                DO UPDATE SET in_time = EXCLUDED.in_time,
                              out_time = EXCLUDED.out_time,
                              hours_served = EXCLUDED.hours_served,
                              notes = COALESCE(EXCLUDED.notes, staff_daily_attendance.notes),
                              updated_at = NOW()
                RETURNING *`,
                [booking_id, assignment_id, staffProfileId, service_date, mergedIn, mergedOut, hoursServed, notes || null]
            );

    return { attendance: result.rows[0], hoursServed };
}

/**
 * @route   PATCH /api/bookings/:booking_id/attendance/time
 * @desc    Sets/edits just the in_time and/or out_time on one assignment's day —
 *          the building block behind staff-swap out/in time capture and behind
 *          editing a past swap's recorded times. Unlike upsertAttendance, either
 *          field alone is enough.
 * @access  Private (SUPER_ADMIN, COORDINATOR, ACCOUNTS)
 * @body    assignment_id, service_date, in_time (optional), out_time (optional),
 *          shift_slot_id (optional), reschedule_id (optional), notes (optional)
 */
exports.setAttendanceTime = async (req, res) => {
    const { booking_id } = req.params;
    const { assignment_id, service_date, in_time, out_time, notes, shift_slot_id, reschedule_id } = req.body;

    try {
        const { attendance } = await applyPartialAttendanceTime(db, {
            booking_id, assignment_id, service_date, in_time, out_time, notes, shift_slot_id, reschedule_id
        });

        logActivity({
            actorUserId: req.user?.user_id,
            actorRole: req.user?.role,
            actionType: 'ATTENDANCE_TIME_EDITED',
            entityType: 'BOOKING',
            entityId: String(booking_id),
            details: { assignment_id, service_date, in_time: attendance.in_time, out_time: attendance.out_time },
        }).catch(err => console.error('Activity log failed:', err));

        res.status(200).json({ status: 'success', data: attendance });
    } catch (error) {
        if (error.statusCode) {
            return res.status(error.statusCode).json({ status: 'error', message: error.message });
        }
        console.error('Set attendance time error:', error);
        res.status(500).json({ status: 'error', message: 'Failed to save attendance time' });
    }
};

/**
 * @route   POST /api/bookings/:booking_id/attendance
 * @desc    Log/update a staff member's in/out time for a given day on a booking.
 *          Computes hours_served from the two timestamps (handles overnight shifts
 *          naturally since both are full timestamps, not bare times).
 * @access  Private (SUPER_ADMIN, COORDINATOR, ACCOUNTS)
 * @body    assignment_id, service_date, in_time, out_time, notes (optional)
 */
exports.upsertAttendance = async (req, res) => {
    const { booking_id } = req.params;
    const { assignment_id, service_date, in_time, out_time, notes, shift_slot_id, reschedule_id } = req.body;

    try {
        const { attendance, hoursServed } = await applyAttendanceTime(db, {
            booking_id, assignment_id, service_date, in_time, out_time, notes, shift_slot_id, reschedule_id
        });

        logActivity({
            actorUserId: req.user?.user_id,
            actorRole: req.user?.role,
            actionType: 'ATTENDANCE_RECORDED',
            entityType: 'BOOKING',
            entityId: String(booking_id),
            details: { assignment_id, service_date, hours_served: hoursServed.toFixed(2) },
        }).catch(err => console.error('Activity log failed:', err));

        res.status(200).json({ status: 'success', data: attendance });
    } catch (error) {
        if (error.statusCode) {
            return res.status(error.statusCode).json({ status: 'error', message: error.message });
        }
        console.error('Upsert attendance error:', error);
        res.status(500).json({ status: 'error', message: 'Failed to save attendance' });
    }
};

/**
 * @route   POST /api/bookings/:booking_id/attendance/absent
 * @desc    Marks a staff member as a no-show for a given day/shift in one step —
 *          no in/out time required. Skips their salary only; does NOT touch the
 *          client invoice for that day/shift (use the Waive action for that, or
 *          the Cover Shift/Reschedule flow if someone else covered the shift).
 * @access  Private (SUPER_ADMIN, COORDINATOR, ACCOUNTS)
 * @body    assignment_id, service_date, shift_slot_id (optional), notes (optional)
 */
/**
 * Core validation + upsert for marking a day where no work was performed —
 * a plain no-show (ABSENT) or one of the admin exception reasons (ON_LEAVE,
 * LEFT_WITHOUT_NOTICE). Shared by the single-shot `markAbsent`/`markException`
 * endpoints and the day-draft confirm flow. See applyAttendanceTime above for
 * the `client`/error-throwing conventions.
 */
async function applyAttendanceException(client, { booking_id, assignment_id, service_date, shift_slot_id, attendance_status, notes, leave_request_id, deciderUserId, deciderName }) {
    if (!assignment_id || !service_date) {
        const err = new Error('assignment_id and service_date are required');
        err.statusCode = 400;
        throw err;
    }

    const assignmentCheck = await client.query(
        `SELECT assignment_id, staff_profile_id, shift_slot_id FROM booking_staff_assignments
         WHERE assignment_id = $1 AND booking_id = $2`,
        [assignment_id, booking_id]
    );

    if (assignmentCheck.rows.length === 0) {
        const err = new Error('Assignment not found for this booking');
        err.statusCode = 404;
        throw err;
    }

    const assignmentShiftSlotId = assignmentCheck.rows[0].shift_slot_id;

    if (assignmentShiftSlotId) {
        if (!shift_slot_id) {
            const err = new Error('shift_slot_id is required for shift-based attendance');
            err.statusCode = 400;
            throw err;
        }
        if (shift_slot_id !== assignmentShiftSlotId) {
            const err = new Error("shift_slot_id does not match this assignment's shift");
            err.statusCode = 400;
            throw err;
        }
    } else if (shift_slot_id) {
        const err = new Error('This assignment is not shift-based; shift_slot_id must not be provided');
        err.statusCode = 400;
        throw err;
    }

    const existing = await client.query(
        `SELECT attendance_id, salary_status FROM staff_daily_attendance
         WHERE assignment_id = $1 AND service_date = $2 AND reschedule_id IS NULL`,
        [assignment_id, service_date]
    );

    if (existing.rows.length > 0 && existing.rows[0].salary_status !== 'PENDING') {
        const err = new Error('This day has already been decided and cannot be edited');
        err.statusCode = 409;
        throw err;
    }

    const staffProfileId = assignmentCheck.rows[0].staff_profile_id;
    const finalNotes = notes || (attendance_status === 'ABSENT' ? 'Marked absent — no-show' : null);
    if (!finalNotes) {
        const err = new Error('A reason is required for this exception');
        err.statusCode = 400;
        throw err;
    }

    const result = assignmentShiftSlotId
        ? await client.query(
            `INSERT INTO staff_daily_attendance (
                booking_id, assignment_id, staff_profile_id, service_date,
                entry_mode, attendance_status, salary_status, decided_by_user_id, decided_by_name, decided_at, notes, shift_slot_id, leave_request_id
            ) VALUES ($1, $2, $3, $4, 'MANUAL', $5, 'SKIPPED', $6, $7, NOW(), $8, $9, $10)
            ON CONFLICT (assignment_id, service_date, shift_slot_id) WHERE shift_slot_id IS NOT NULL
            DO UPDATE SET in_time = NULL,
                          out_time = NULL,
                          hours_served = NULL,
                          attendance_status = EXCLUDED.attendance_status,
                          salary_status = 'SKIPPED',
                          salary_amount = NULL,
                          salary_transaction_id = NULL,
                          decided_by_user_id = EXCLUDED.decided_by_user_id,
                          decided_by_name = EXCLUDED.decided_by_name,
                          decided_at = NOW(),
                          notes = EXCLUDED.notes,
                          leave_request_id = EXCLUDED.leave_request_id,
                          updated_at = NOW()
            RETURNING *`,
            [booking_id, assignment_id, staffProfileId, service_date, attendance_status, deciderUserId || null, deciderName, finalNotes, assignmentShiftSlotId, leave_request_id || null]
        )
        : await client.query(
            `INSERT INTO staff_daily_attendance (
                booking_id, assignment_id, staff_profile_id, service_date,
                entry_mode, attendance_status, salary_status, decided_by_user_id, decided_by_name, decided_at, notes, leave_request_id
            ) VALUES ($1, $2, $3, $4, 'MANUAL', $5, 'SKIPPED', $6, $7, NOW(), $8, $9)
            ON CONFLICT (assignment_id, service_date) WHERE shift_slot_id IS NULL
            DO UPDATE SET in_time = NULL,
                          out_time = NULL,
                          hours_served = NULL,
                          attendance_status = EXCLUDED.attendance_status,
                          salary_status = 'SKIPPED',
                          salary_amount = NULL,
                          salary_transaction_id = NULL,
                          decided_by_user_id = EXCLUDED.decided_by_user_id,
                          decided_by_name = EXCLUDED.decided_by_name,
                          decided_at = NOW(),
                          notes = EXCLUDED.notes,
                          leave_request_id = EXCLUDED.leave_request_id,
                          updated_at = NOW()
            RETURNING *`,
            [booking_id, assignment_id, staffProfileId, service_date, attendance_status, deciderUserId || null, deciderName, finalNotes, leave_request_id || null]
        );

    return { attendance: result.rows[0], notes: finalNotes };
}

const EXCEPTION_ACTION_TYPES = {
    ABSENT: 'STAFF_MARKED_ABSENT',
    ON_LEAVE: 'STAFF_ON_LEAVE_MARKED',
    LEFT_WITHOUT_NOTICE: 'STAFF_LEFT_WITHOUT_NOTICE',
};

async function handleAttendanceException(req, res, attendance_status) {
    const { booking_id } = req.params;
    const { assignment_id, service_date, shift_slot_id, notes, leave_request_id } = req.body;

    try {
        const decidedByName = await getDeciderName(req.user?.user_id);
        const { attendance, notes: finalNotes } = await applyAttendanceException(db, {
            booking_id, assignment_id, service_date, shift_slot_id, attendance_status, notes, leave_request_id,
            deciderUserId: req.user?.user_id, deciderName: decidedByName
        });

        // This still "decides" the day (salary_status -> SKIPPED) — a VISITING
        // booking's one-time visit may now be fully decided (salary + invoice), in which
        // case it should auto-complete rather than sit ACTIVE waiting for a manual close-out.
        const autoCompleteClient = await db.pool.connect();
        try {
            await autoCompleteClient.query('BEGIN');
            await maybeAutoCompleteVisitingBooking(autoCompleteClient, booking_id);
            await autoCompleteClient.query('COMMIT');
        } catch (autoCompleteErr) {
            await autoCompleteClient.query('ROLLBACK');
            console.error('Auto-complete check failed after attendance exception:', autoCompleteErr);
        } finally {
            autoCompleteClient.release();
        }

        logActivity({
            actorUserId: req.user?.user_id,
            actorRole: req.user?.role,
            actionType: EXCEPTION_ACTION_TYPES[attendance_status],
            entityType: 'BOOKING',
            entityId: String(booking_id),
            details: { assignment_id, service_date, notes: finalNotes },
        }).catch(err => console.error('Activity log failed:', err));

        res.status(200).json({ status: 'success', data: attendance });
    } catch (error) {
        if (error.statusCode) {
            return res.status(error.statusCode).json({ status: 'error', message: error.message });
        }
        console.error(`Mark attendance ${attendance_status} error:`, error);
        res.status(500).json({ status: 'error', message: 'Failed to save attendance exception' });
    }
}

exports.markAbsent = (req, res) => handleAttendanceException(req, res, 'ABSENT');

/**
 * @route   POST /api/bookings/:booking_id/attendance/exception
 * @desc    Records why a day is unusual beyond a plain no-show — the staff
 *          member went on leave mid-assignment, or left without telling
 *          anyone. Behaves like markAbsent (salary_status -> SKIPPED, no
 *          in/out time) but requires a reason and is labeled/audited
 *          distinctly. Does not itself trigger a staff swap — use the
 *          existing Swap Staff action separately if a replacement is needed.
 * @access  Private (SUPER_ADMIN, COORDINATOR, ACCOUNTS)
 * @body    assignment_id, service_date, shift_slot_id (optional),
 *          attendance_status ('ON_LEAVE' | 'LEFT_WITHOUT_NOTICE'), notes (required),
 *          leave_request_id (optional)
 */
exports.markException = (req, res) => {
    const { attendance_status } = req.body;
    if (!['ON_LEAVE', 'LEFT_WITHOUT_NOTICE'].includes(attendance_status)) {
        return res.status(400).json({ status: 'error', message: "attendance_status must be 'ON_LEAVE' or 'LEFT_WITHOUT_NOTICE'" });
    }
    return handleAttendanceException(req, res, attendance_status);
};

/**
 * Core validation + upsert for a flat "present" mark — no in/out time, salary
 * decided later off the assignment's flat daily_rate. Only valid for a day
 * that isn't this assignment's own start/end date (those still need a real
 * in/out time via applyAttendanceTime, since partial-day billing depends on
 * the hour).
 */
async function applyAttendancePresentFlat(client, { booking_id, assignment_id, service_date, shift_slot_id }) {
    if (!assignment_id || !service_date) {
        const err = new Error('assignment_id and service_date are required');
        err.statusCode = 400;
        throw err;
    }

    const assignmentCheck = await client.query(
        `SELECT assignment_id, staff_profile_id, shift_slot_id,
                service_start_date::text as service_start_date,
                service_end_date::text as service_end_date
         FROM booking_staff_assignments WHERE assignment_id = $1 AND booking_id = $2`,
        [assignment_id, booking_id]
    );

    if (assignmentCheck.rows.length === 0) {
        const err = new Error('Assignment not found for this booking');
        err.statusCode = 404;
        throw err;
    }

    const assignment = assignmentCheck.rows[0];
    const assignmentShiftSlotId = assignment.shift_slot_id;

    if (assignmentShiftSlotId) {
        if (!shift_slot_id) {
            const err = new Error('shift_slot_id is required for shift-based attendance');
            err.statusCode = 400;
            throw err;
        }
        if (shift_slot_id !== assignmentShiftSlotId) {
            const err = new Error("shift_slot_id does not match this assignment's shift");
            err.statusCode = 400;
            throw err;
        }
    } else if (shift_slot_id) {
        const err = new Error('This assignment is not shift-based; shift_slot_id must not be provided');
        err.statusCode = 400;
        throw err;
    }

    const isBoundaryDay = (assignment.service_start_date && assignment.service_start_date === service_date)
        || (assignment.service_end_date && assignment.service_end_date === service_date);

    if (isBoundaryDay) {
        const err = new Error('This is a boundary day for the assignment (start or end date) — log an in/out time instead of a flat present mark');
        err.statusCode = 400;
        throw err;
    }

    const existing = await client.query(
        `SELECT attendance_id, salary_status FROM staff_daily_attendance
         WHERE assignment_id = $1 AND service_date = $2 AND reschedule_id IS NULL`,
        [assignment_id, service_date]
    );

    if (existing.rows.length > 0 && existing.rows[0].salary_status !== 'PENDING') {
        const err = new Error('This day has already been decided and cannot be edited');
        err.statusCode = 409;
        throw err;
    }

    const staffProfileId = assignment.staff_profile_id;

    const result = assignmentShiftSlotId
        ? await client.query(
            `INSERT INTO staff_daily_attendance (
                booking_id, assignment_id, staff_profile_id, service_date,
                entry_mode, attendance_status, shift_slot_id
            ) VALUES ($1, $2, $3, $4, 'MANUAL', 'PRESENT', $5)
            ON CONFLICT (assignment_id, service_date, shift_slot_id) WHERE shift_slot_id IS NOT NULL
            DO UPDATE SET in_time = NULL,
                          out_time = NULL,
                          hours_served = NULL,
                          attendance_status = 'PRESENT',
                          notes = NULL,
                          updated_at = NOW()
            RETURNING *`,
            [booking_id, assignment_id, staffProfileId, service_date, assignmentShiftSlotId]
        )
        : await client.query(
            `INSERT INTO staff_daily_attendance (
                booking_id, assignment_id, staff_profile_id, service_date,
                entry_mode, attendance_status
            ) VALUES ($1, $2, $3, $4, 'MANUAL', 'PRESENT')
            ON CONFLICT (assignment_id, service_date) WHERE shift_slot_id IS NULL
            DO UPDATE SET in_time = NULL,
                          out_time = NULL,
                          hours_served = NULL,
                          attendance_status = 'PRESENT',
                          notes = NULL,
                          updated_at = NOW()
            RETURNING *`,
            [booking_id, assignment_id, staffProfileId, service_date]
        );

    return { attendance: result.rows[0] };
}

/**
 * @route   POST /api/bookings/:booking_id/attendance/present
 * @desc    One-tap flat "present" mark for a non-boundary day — no in/out
 *          time captured. Salary is decided later off the assignment's flat
 *          daily_rate via confirmSalary. Rejects boundary (assignment
 *          start/end) days — use upsertAttendance for those.
 * @access  Private (SUPER_ADMIN, COORDINATOR, ACCOUNTS)
 * @body    assignment_id, service_date, shift_slot_id (optional)
 */
exports.markPresent = async (req, res) => {
    const { booking_id } = req.params;
    const { assignment_id, service_date, shift_slot_id } = req.body;

    try {
        const { attendance } = await applyAttendancePresentFlat(db, { booking_id, assignment_id, service_date, shift_slot_id });

        logActivity({
            actorUserId: req.user?.user_id,
            actorRole: req.user?.role,
            actionType: 'ATTENDANCE_RECORDED',
            entityType: 'BOOKING',
            entityId: String(booking_id),
            details: { assignment_id, service_date, attendance_status: 'PRESENT' },
        }).catch(err => console.error('Activity log failed:', err));

        res.status(200).json({ status: 'success', data: attendance });
    } catch (error) {
        if (error.statusCode) {
            return res.status(error.statusCode).json({ status: 'error', message: error.message });
        }
        console.error('Mark attendance present error:', error);
        res.status(500).json({ status: 'error', message: 'Failed to mark present' });
    }
};

/**
 * Core logic for deciding a logged day's salary. MUST be called within an
 * open transaction on `client` (it locks the attendance row FOR UPDATE and,
 * on approve, calls creditStaffSalary) — shared by the single-shot
 * `confirmSalary` endpoint and the day-draft confirm flow.
 */
async function applySalaryDecision(client, { attendance_id, approve, amount, deciderUserId, deciderName }) {
    if (typeof approve !== 'boolean') {
        const err = new Error('approve (boolean) is required');
        err.statusCode = 400;
        throw err;
    }

    const attendanceRes = await client.query(
        `SELECT * FROM staff_daily_attendance WHERE attendance_id = $1 FOR UPDATE`,
        [attendance_id]
    );

    if (attendanceRes.rows.length === 0) {
        const err = new Error('Attendance record not found');
        err.statusCode = 404;
        throw err;
    }

    const attendance = attendanceRes.rows[0];

    if (attendance.salary_status !== 'PENDING') {
        const err = new Error('This day has already been decided');
        err.statusCode = 409;
        throw err;
    }

    if (attendance.hours_served === null && attendance.attendance_status !== 'PRESENT') {
        const err = new Error('In/out time must be logged before confirming salary');
        err.statusCode = 400;
        throw err;
    }

    let salaryTransactionId = null;
    let salaryAmount = null;

    if (approve) {
        if (amount !== undefined && amount !== null && amount !== '') {
            salaryAmount = parseFloat(amount);
            if (Number.isNaN(salaryAmount) || salaryAmount <= 0) {
                const err = new Error('amount must be a positive number');
                err.statusCode = 400;
                throw err;
            }
        } else {
            const assignmentRes = await client.query(
                `SELECT daily_rate FROM booking_staff_assignments WHERE assignment_id = $1`,
                [attendance.assignment_id]
            );
            salaryAmount = parseFloat(assignmentRes.rows[0].daily_rate);
        }

        salaryTransactionId = await creditStaffSalary(client, {
            staff_profile_id: attendance.staff_profile_id,
            booking_id: attendance.booking_id,
            amount: salaryAmount,
            notes: `Daily earnings for ${attendance.service_date} (${attendance.hours_served}h served) — manually confirmed`,
            work_date: attendance.service_date
        });
    }

    const updated = await client.query(
        `UPDATE staff_daily_attendance
         SET salary_status = $1,
             salary_amount = $2,
             salary_transaction_id = $3,
             decided_by_user_id = $4,
             decided_by_name = $5,
             decided_at = NOW(),
             updated_at = NOW()
         WHERE attendance_id = $6
         RETURNING *`,
        [approve ? 'PAID' : 'SKIPPED', salaryAmount, salaryTransactionId, deciderUserId || null, deciderName, attendance_id]
    );

    return { attendance: updated.rows[0], booking_id: attendance.booking_id, salaryAmount };
}

/**
 * Settles the pay for one assignment's boundary day(s) — the day the staff member
 * arrived and the day they left — as a single act at the end of the assignment.
 *
 * Those days are deliberately left PENDING for the whole run of the assignment:
 * the cron skips auto-pay on both (see cron/dailyInvoicing.js), because a partial
 * first day and a partial last day are worth whatever the admin judges them to be
 * once the real hours on each end are known. Both ends are only known when the
 * staff member actually leaves, so both are decided here, together.
 *
 * `days` is [{ service_date, in_time?, out_time?, approve, amount? }]. An
 * assignment that started and ended on the same day — the client sent the staff
 * member home on arrival — has ONE entry, not two: there is a single real in→out
 * span, not two midnight-bounded halves.
 *
 * A day that was already decided (under the older on-the-day flow, or by a repeat
 * submission) is left exactly as it stands rather than treated as an error, so a
 * half-migrated assignment can still be settled for whichever end is outstanding.
 */
async function settleBoundaryPay(client, { booking_id, assignment_id, days, deciderUserId, deciderName }) {
    if (!Array.isArray(days) || days.length === 0) {
        const err = new Error('At least one day is required to settle');
        err.statusCode = 400;
        throw err;
    }

    const settled = [];

    for (const day of days) {
        const { service_date, in_time, out_time, approve, amount } = day;

        if (!service_date) {
            const err = new Error('service_date is required for each day being settled');
            err.statusCode = 400;
            throw err;
        }

        // Checked before writing times: applyPartialAttendanceTime refuses to edit
        // an already-decided day, so a retry would fail here rather than no-op.
        const existingRes = await client.query(
            `SELECT attendance_id, salary_status FROM staff_daily_attendance
             WHERE assignment_id = $1 AND service_date = $2 AND reschedule_id IS NULL`,
            [assignment_id, service_date]
        );
        const existing = existingRes.rows[0] || null;

        if (existing && existing.salary_status !== 'PENDING') {
            settled.push({ service_date, attendance_id: existing.attendance_id, already_decided: true });
            continue;
        }

        if (in_time || out_time) {
            await applyPartialAttendanceTime(client, {
                booking_id, assignment_id, service_date, in_time, out_time,
            });
        }

        const rowRes = await client.query(
            `SELECT attendance_id FROM staff_daily_attendance
             WHERE assignment_id = $1 AND service_date = $2 AND reschedule_id IS NULL`,
            [assignment_id, service_date]
        );
        if (rowRes.rows.length === 0) {
            const err = new Error(`No attendance is logged for ${service_date} — record the in/out time before settling pay for it`);
            err.statusCode = 400;
            throw err;
        }

        const { attendance, salaryAmount } = await applySalaryDecision(client, {
            attendance_id: rowRes.rows[0].attendance_id,
            approve, amount, deciderUserId, deciderName,
        });

        settled.push({
            service_date,
            attendance_id: attendance.attendance_id,
            approve,
            salary_amount: salaryAmount,
        });
    }

    return settled;
}

/**
 * Re-decides the staff pay for the days a BACKDATED LIVE_IN swap reaches back over.
 *
 * When a swap is logged late, the nightly cron has already auto-paid the outgoing
 * staff member for every day from the real swap date up to its last run, and the
 * incoming staff member has nothing for those days at all. The admin picks, per
 * day and per staff member, who should be paid; this applies that in the swap's
 * own transaction so the swap and the money never disagree.
 *
 * oldStaffDays: [{ attendance_id, pay, amount? }] — only already-PAID rows of the
 *   outgoing staff on/after the swap date. pay=false reverses the salary (row
 *   becomes REVOKED, original CREDIT kept as the audit trail, same as
 *   markAbsentRange); pay=true with a different amount restates it through
 *   correctSalaryAmount; pay=true with the same amount leaves it alone.
 * newStaffDays: [{ service_date, pay, amount? }] — the incoming staff's days. A
 *   PRESENT row is created if none exists, then decided through the ordinary
 *   applySalaryDecision (PAID or SKIPPED). Days already decided are left as is.
 *
 * Client invoices are not touched — the client is billed per day regardless of
 * which staff member was on site.
 */
async function applyBackdatedSwapPay(client, {
    booking_id, outgoing_staff_id, new_assignment_id, swap_date, business_date,
    oldStaffDays = [], newStaffDays = [], reason, deciderUserId, deciderName,
    label = 'Backdated swap',
}) {
    const badRequest = (message) => { const err = new Error(message); err.statusCode = 400; return err; };
    const inWindow = (d) => d >= swap_date && d <= business_date;
    const parseAmount = (amount) => {
        if (amount === undefined || amount === null || amount === '') return null;
        const n = Number(amount);
        if (Number.isNaN(n) || n <= 0) throw badRequest('Each paid day needs a positive amount');
        return n;
    };
    const why = `${label} (${swap_date})${reason ? ` — ${reason}` : ''}`;
    const result = { old_staff: [], new_staff: [] };

    const seenAttendance = new Set();
    for (const day of oldStaffDays) {
        if (!day?.attendance_id || typeof day.pay !== 'boolean') throw badRequest('Each outgoing-staff day needs attendance_id and pay');
        if (seenAttendance.has(day.attendance_id)) throw badRequest('The same outgoing-staff day was sent twice');
        seenAttendance.add(day.attendance_id);

        const rowRes = await client.query(
            `SELECT attendance_id, staff_profile_id, service_date::text AS service_date, shift_slot_id,
                    salary_status, salary_amount
             FROM staff_daily_attendance
             WHERE attendance_id = $1 AND booking_id = $2
             FOR UPDATE`,
            [day.attendance_id, booking_id]
        );
        const row = rowRes.rows[0];
        if (!row) throw badRequest('An outgoing-staff day does not belong to this booking');
        if (row.staff_profile_id !== outgoing_staff_id || row.shift_slot_id) throw badRequest(`${row.service_date} is not a day of the outgoing staff member`);
        if (!inWindow(row.service_date)) throw badRequest(`${row.service_date} is outside the swap window (${swap_date} to ${business_date})`);
        if (row.salary_status !== 'PAID') {
            result.old_staff.push({ service_date: row.service_date, skipped: `already ${row.salary_status.toLowerCase()}` });
            continue;
        }

        const paidAmount = Number(row.salary_amount || 0);
        if (!day.pay) {
            const reversalTransactionId = paidAmount > 0
                ? await reverseStaffSalary(client, {
                    staff_profile_id: row.staff_profile_id,
                    booking_id,
                    amount: paidAmount,
                    notes: `Reversal of ${row.service_date} salary — ${why}`,
                    work_date: row.service_date,
                })
                : null;
            await client.query(
                `UPDATE staff_daily_attendance
                 SET salary_status = 'REVOKED',
                     reversal_transaction_id = $1,
                     revoked_at = NOW(),
                     revoked_by_user_id = $2,
                     revoked_by_name = $3,
                     revoke_reason = $4,
                     updated_at = NOW()
                 WHERE attendance_id = $5`,
                [reversalTransactionId, deciderUserId || null, deciderName, why, row.attendance_id]
            );
            result.old_staff.push({ service_date: row.service_date, action: 'REVOKED', amount: paidAmount });
            continue;
        }

        const newAmount = parseAmount(day.amount);
        if (newAmount !== null && Math.abs(newAmount - paidAmount) >= 0.005) {
            await correctSalaryAmount(client, {
                booking_id, attendance_id: row.attendance_id, new_amount: newAmount,
                reason: why, actorUserId: deciderUserId, actorName: deciderName,
            });
            result.old_staff.push({ service_date: row.service_date, action: 'CORRECTED', old_amount: paidAmount, amount: newAmount });
        } else {
            result.old_staff.push({ service_date: row.service_date, action: 'KEPT', amount: paidAmount });
        }
    }

    if (newStaffDays.length > 0) {
        const assignmentRes = await client.query(
            `SELECT staff_profile_id FROM booking_staff_assignments WHERE assignment_id = $1 AND booking_id = $2`,
            [new_assignment_id, booking_id]
        );
        const newStaffId = assignmentRes.rows[0]?.staff_profile_id;
        if (!newStaffId) throw badRequest('Incoming assignment not found');

        const seenDates = new Set();
        for (const day of newStaffDays) {
            const service_date = String(day?.service_date || '').slice(0, 10);
            if (!ISO_DATE.test(service_date) || typeof day.pay !== 'boolean') throw badRequest('Each incoming-staff day needs service_date and pay');
            if (seenDates.has(service_date)) throw badRequest(`${service_date} was sent twice for the incoming staff member`);
            seenDates.add(service_date);
            if (!inWindow(service_date)) throw badRequest(`${service_date} is outside the swap window (${swap_date} to ${business_date})`);
            const amount = day.pay ? parseAmount(day.amount) : null;

            await client.query(
                `INSERT INTO staff_daily_attendance (
                    booking_id, assignment_id, staff_profile_id, service_date, entry_mode, attendance_status
                ) VALUES ($1, $2, $3, $4, 'MANUAL', 'PRESENT')
                ON CONFLICT (assignment_id, service_date) WHERE shift_slot_id IS NULL DO NOTHING`,
                [booking_id, new_assignment_id, newStaffId, service_date]
            );
            const rowRes = await client.query(
                `SELECT attendance_id, salary_status FROM staff_daily_attendance
                 WHERE assignment_id = $1 AND service_date = $2 AND shift_slot_id IS NULL AND reschedule_id IS NULL`,
                [new_assignment_id, service_date]
            );
            const row = rowRes.rows[0];
            if (row.salary_status !== 'PENDING') {
                result.new_staff.push({ service_date, skipped: `already ${row.salary_status.toLowerCase()}` });
                continue;
            }

            const { salaryAmount } = await applySalaryDecision(client, {
                attendance_id: row.attendance_id, approve: day.pay, amount, deciderUserId, deciderName,
            });
            await client.query(
                `UPDATE staff_daily_attendance SET notes = CONCAT_WS(' | ', NULLIF(notes, ''), $1::text) WHERE attendance_id = $2`,
                [why, row.attendance_id]
            );
            result.new_staff.push({ service_date, action: day.pay ? 'PAID' : 'SKIPPED', amount: salaryAmount });
        }
    }

    return result;
}

// A DATE column read back through pg arrives as a Date pinned to local midnight,
// so an ISO slice would report the previous day east of UTC — read the calendar
// parts off it instead.
const toDateOnly = (value) => (value instanceof Date
    ? `${value.getFullYear()}-${String(value.getMonth() + 1).padStart(2, '0')}-${String(value.getDate()).padStart(2, '0')}`
    : String(value).slice(0, 10));

/**
 * The boundary days of an assignment — the day it started and the day it ended —
 * which are the only days settleBoundaryPay is allowed to touch. Collapses to a
 * single date when an assignment began and ended on the same day. Empty for an
 * assignment that hasn't ended yet, since its last day isn't known.
 */
function boundaryDatesFor({ service_start_date, service_end_date }) {
    if (!service_start_date || !service_end_date) return [];
    const start = toDateOnly(service_start_date);
    const end = toDateOnly(service_end_date);
    return start === end ? [start] : [start, end];
}

/**
 * @route   POST /api/attendance/:attendance_id/confirm-salary
 * @desc    Admin decision on whether to pay a staff member's salary for a logged day.
 *          The 12h-served threshold is informational only — the decision is always
 *          a manual judgement call.
 * @access  Private (SUPER_ADMIN, COORDINATOR, ACCOUNTS)
 * @body    approve (boolean), amount (optional — overrides the assignment's daily_rate)
 */
exports.confirmSalary = async (req, res) => {
    const { attendance_id } = req.params;
    const { approve, amount } = req.body;

    const client = await db.pool.connect();

    try {
        await client.query('BEGIN');

        const decidedByName = await getDeciderName(req.user?.user_id);
        const { attendance, booking_id, salaryAmount } = await applySalaryDecision(client, {
            attendance_id, approve, amount, deciderUserId: req.user?.user_id, deciderName: decidedByName
        });

        // A VISITING booking's one-time visit may now be fully decided (salary + invoice)
        // — auto-complete it rather than leaving it ACTIVE for a manual close-out.
        await maybeAutoCompleteVisitingBooking(client, booking_id);

        await client.query('COMMIT');

        logActivity({
            actorUserId: req.user?.user_id,
            actorRole: req.user?.role,
            actionType: approve ? 'STAFF_SALARY_CONFIRMED' : 'STAFF_SALARY_SKIPPED',
            entityType: 'BOOKING',
            entityId: String(booking_id),
            details: { attendance_id, service_date: attendance.service_date, amount: salaryAmount },
        }).catch(err => console.error('Activity log failed:', err));

        res.status(200).json({ status: 'success', data: attendance });
    } catch (error) {
        await client.query('ROLLBACK');
        if (error.statusCode) {
            return res.status(error.statusCode).json({ status: 'error', message: error.message });
        }
        console.error('Confirm salary error:', error);
        res.status(500).json({ status: 'error', message: 'Failed to confirm salary decision' });
    } finally {
        client.release();
    }
};

/**
 * @route   POST /api/bookings/:booking_id/attendance/revoke
 * @desc    Corrects a wrongly paid/invoiced day (or single shift, for SHIFT_BASED) for
 *          a LIVE_IN or SHIFT_BASED booking (e.g. a no-show that was already
 *          credited/charged). Reverses BOTH the staff salary and the client invoice
 *          for each selected target, without mutating the original rows — those stay
 *          as the audit trail; a second, linked transaction does the actual reversal
 *          (see billingService.reverseStaffSalary/reverseServiceInvoice).
 *          WALLET_REFUND_EXTEND additionally pushes bookings.scheduled_end_time out by
 *          1 day per revoked date, LIVE_IN only (SHIFT_BASED has no such column — its
 *          calendar "planned days" already stretches automatically from the
 *          WALLET_REFUND-category credit, since it's computed live as total_paid ÷
 *          rate). Gated by ATTENDANCE_REVOKE, plus the acting user re-entering their
 *          OWN login password as an extra confirmation step since this moves money
 *          on both sides of a booking.
 * @access  Private (ATTENDANCE_REVOKE)
 * @body    targets ({ service_date, shift_slot_id }[] — shift_slot_id null for LIVE_IN),
 *          reason (string), password (string), settlement_action (optional, WALLET_REFUND default)
 */
const VALID_SETTLEMENT_ACTIONS = ['WALLET_REFUND', 'WALLET_REFUND_EXTEND', 'BANK_REFUND', 'NO_REFUND'];

// How much of each target day's invoice the client actually paid, from the per-day payment
// allocation (services/dayAllocation.js). The allocation is brought up to date first: it is only
// refreshed when a booking changes, so on its own it can be stale. Must run in an open transaction.
// Returns Map(daily_invoice_id → { service_date, shift_slot_id, amount, paid }) for INVOICED days.
const loadDayPaidState = async (client, booking_id, targets) => {
    await reconcileBookingDays(client, booking_id);
    const state = new Map();
    for (const { service_date, shift_slot_id = null } of targets) {
        const r = await client.query(
            `SELECT daily_invoice_id, amount FROM booking_daily_invoices
             WHERE booking_id = $1 AND service_date = $2 AND shift_slot_id IS NOT DISTINCT FROM $3 AND status = 'INVOICED'`,
            [booking_id, service_date, shift_slot_id]
        );
        for (const row of r.rows) {
            state.set(row.daily_invoice_id, {
                service_date, shift_slot_id,
                amount: Number(row.amount || 0),
                paid: await paidOnDay(client, row.daily_invoice_id),
            });
        }
    }
    // A day with no allocation is only really unpaid while the booking owes for it: if the booking's
    // cash is sitting on other days (or unallocated) the day was paid in practice and takes the
    // refund path (billingService.isDayReallyUnpaid, CL-03372).
    let owing = await bookingOwingNow(client, booking_id);
    for (const s of state.values()) {
        s.unpaid = s.amount > 0.005 && s.paid <= 0.005 && owing >= s.amount - 0.005;
        if (s.unpaid) owing -= s.amount;
    }
    return state;
};
const isUnpaidDay = (s) => !!s && s.unpaid === true;

/**
 * @route   POST /api/bookings/:booking_id/attendance/revoke-preview
 * @desc    For the revoke modal: which of the selected days were never paid (and so will be
 *          cancelled with no charge whatever settlement is chosen). Read-only — the allocation
 *          refresh runs in a transaction that is rolled back.
 * @body    targets ({ service_date, shift_slot_id }[])
 */
exports.previewRevokeDays = async (req, res) => {
    const { booking_id } = req.params;
    const { targets } = req.body || {};
    if (!Array.isArray(targets) || targets.length === 0 || targets.some(t => !t || !t.service_date)) {
        return res.status(400).json({ status: 'error', message: 'targets (non-empty array of { service_date, shift_slot_id }) is required' });
    }
    const client = await db.pool.connect();
    try {
        await client.query('BEGIN');
        const state = await loadDayPaidState(client, booking_id, targets);
        await client.query('ROLLBACK');
        const days = [...state.values()].map((s) => ({
            service_date: s.service_date, shift_slot_id: s.shift_slot_id, amount: s.amount, paid: s.paid, unpaid: isUnpaidDay(s),
        }));
        res.status(200).json({
            status: 'success',
            data: { days, all_unpaid: days.length > 0 && days.every((d) => d.unpaid), any_unpaid: days.some((d) => d.unpaid) },
        });
    } catch (error) {
        await client.query('ROLLBACK').catch(() => {});
        console.error('Revoke preview error:', error);
        res.status(500).json({ status: 'error', message: 'Failed to check the selected day(s)' });
    } finally {
        client.release();
    }
};

exports.revokeDays = async (req, res) => {
    const { booking_id } = req.params;
    const { targets, reason, password, settlement_action } = req.body;

    // Permission is already gated at the route level (requirePermission('ATTENDANCE_REVOKE')).
    // The password below is verified against the logged-in user (req.user), not a Super Admin.

    if (!Array.isArray(targets) || targets.length === 0 || targets.some(t => !t || !t.service_date)) {
        return res.status(400).json({ status: 'error', message: 'targets (non-empty array of { service_date, shift_slot_id }) is required' });
    }
    if (!reason || !reason.trim()) {
        return res.status(400).json({ status: 'error', message: 'A reason is required' });
    }
    if (!password) {
        return res.status(400).json({ status: 'error', message: 'Password confirmation is required' });
    }
    const settlementAction = settlement_action || 'WALLET_REFUND';
    if (!VALID_SETTLEMENT_ACTIONS.includes(settlementAction)) {
        return res.status(400).json({ status: 'error', message: 'Invalid settlement_action' });
    }

    try {
        const userRes = await db.query('SELECT password_hash FROM users WHERE user_id = $1', [req.user.user_id]);
        if (userRes.rows.length === 0) {
            return res.status(401).json({ status: 'error', message: 'Could not verify your account' });
        }
        const passwordMatches = await bcrypt.compare(password, userRes.rows[0].password_hash);
        if (!passwordMatches) {
            return res.status(401).json({ status: 'error', message: 'Incorrect password' });
        }
    } catch (error) {
        console.error('Revoke password verification error:', error);
        return res.status(500).json({ status: 'error', message: 'Failed to verify password' });
    }

    const client = await db.pool.connect();

    try {
        await client.query('BEGIN');

        const bookingRes = await client.query(
            `SELECT booking_id, client_id, service_model FROM bookings WHERE booking_id = $1 FOR UPDATE`,
            [booking_id]
        );

        if (bookingRes.rows.length === 0) {
            await client.query('ROLLBACK');
            return res.status(404).json({ status: 'error', message: 'Booking not found' });
        }

        const booking = bookingRes.rows[0];

        if (!['LIVE_IN', 'SHIFT_BASED'].includes(booking.service_model)) {
            await client.query('ROLLBACK');
            return res.status(400).json({ status: 'error', message: 'Revoking a day is only supported for LIVE_IN and SHIFT_BASED bookings' });
        }
        if (settlementAction === 'WALLET_REFUND_EXTEND' && booking.service_model !== 'LIVE_IN') {
            await client.query('ROLLBACK');
            return res.status(400).json({ status: 'error', message: 'WALLET_REFUND_EXTEND is only available for LIVE_IN bookings' });
        }

        const decidedByName = await getDeciderName(req.user?.user_id);
        const revoked = [];
        const skipped = [];
        const salaryReversed = [];
        const invoiceReversed = [];
        let cancelledUnpaidTotal = 0;
        const cancelledUnpaid = []; // days never paid → cancelled with no charge (see cancelUnpaidInvoice)
        let walletRefunded = 0;
        let appliedToUnpaid = 0;
        const extendedDates = new Set();
        // Decided BEFORE anything is reversed, from an up-to-date allocation: reversing one day can
        // move payments between the others.
        const paidState = await loadDayPaidState(client, booking_id, targets);

        for (const { service_date: serviceDate, shift_slot_id: shiftSlotId = null } of targets) {
            let touchedThisTarget = false;

            const attendanceRes = await client.query(
                `SELECT * FROM staff_daily_attendance
                 WHERE booking_id = $1 AND service_date = $2 AND shift_slot_id IS NOT DISTINCT FROM $3
                 FOR UPDATE`,
                [booking_id, serviceDate, shiftSlotId]
            );

            for (const attendance of attendanceRes.rows) {
                if (attendance.salary_status !== 'PAID') continue;

                const reversalTransactionId = await reverseStaffSalary(client, {
                    staff_profile_id: attendance.staff_profile_id,
                    booking_id,
                    amount: attendance.salary_amount,
                    notes: `Reversal of ${serviceDate} salary — ${reason}`,
                    work_date: serviceDate
                });

                await client.query(
                    `UPDATE staff_daily_attendance
                     SET salary_status = 'REVOKED',
                         reversal_transaction_id = $1,
                         revoked_at = NOW(),
                         revoked_by_user_id = $2,
                         revoked_by_name = $3,
                         revoke_reason = $4,
                         updated_at = NOW()
                     WHERE attendance_id = $5`,
                    [reversalTransactionId, req.user?.user_id || null, decidedByName, reason, attendance.attendance_id]
                );

                salaryReversed.push(serviceDate);
                touchedThisTarget = true;
            }

            const invoiceRes = await client.query(
                `SELECT * FROM booking_daily_invoices
                 WHERE booking_id = $1 AND service_date = $2 AND shift_slot_id IS NOT DISTINCT FROM $3
                 FOR UPDATE`,
                [booking_id, serviceDate, shiftSlotId]
            );

            for (const invoice of invoiceRes.rows) {
                if (invoice.status !== 'INVOICED') continue;

                // A day the client never paid can only be cancelled with no charge.
                const unpaid = isUnpaidDay(paidState.get(invoice.daily_invoice_id));
                const dayAction = unpaid ? 'NO_CHARGE' : settlementAction;
                const outcome = {};
                const reversalTransactionId = unpaid
                    ? await cancelUnpaidServiceInvoice(client, {
                        booking_id, client_id: booking.client_id, amount: invoice.amount, serviceDate, reason,
                    })
                    : await reverseServiceInvoice(client, {
                        outcome,
                        booking_id,
                        client_id: booking.client_id,
                        amount: invoice.amount,
                        notes: `Reversal of ${serviceDate} invoice — ${reason}`,
                        settlementAction
                    });
                if (unpaid) { cancelledUnpaid.push(serviceDate); cancelledUnpaidTotal += Number(invoice.amount || 0); }

                await client.query(
                    `UPDATE booking_daily_invoices
                     SET status = 'REVOKED',
                         reversal_transaction_id = $1,
                         revoked_at = NOW(),
                         revoked_by_user_id = $2,
                         revoked_by_name = $3,
                         revoke_reason = $4,
                         settlement_action = $5,
                         updated_at = NOW()
                     WHERE daily_invoice_id = $6`,
                    [reversalTransactionId, req.user?.user_id || null, decidedByName, reason, dayAction, invoice.daily_invoice_id]
                );

                await releaseDay(client, invoice.daily_invoice_id, 'Day revoked');
                walletRefunded += outcome.refundedToWallet || 0;
                appliedToUnpaid += outcome.appliedToUnpaid || 0;
                invoiceReversed.push(serviceDate);
                touchedThisTarget = true;
                if (dayAction === 'WALLET_REFUND_EXTEND') extendedDates.add(serviceDate);
            }

            if (touchedThisTarget) revoked.push(serviceDate);
            else skipped.push(serviceDate);
        }

        if (invoiceReversed.length > 0) await reconcileBookingDays(client, booking_id);
        await releaseCancelledDaySurplus(client, booking_id, cancelledUnpaidTotal);

        if (revoked.length === 0) {
            await client.query('ROLLBACK');
            return res.status(400).json({ status: 'error', message: 'Nothing to revoke for the selected day(s)/shift(s) — they may already be revoked or were never paid/invoiced' });
        }

        // Push scheduled_end_time out by 1 day per distinct date whose invoice was
        // actually reversed under WALLET_REFUND_EXTEND — one UPDATE per date so a
        // multi-day batch extends proportionally. No-op (WHERE guard) for a booking
        // with no fixed end date set.
        for (const _ of extendedDates) {
            await client.query(
                `UPDATE bookings SET scheduled_end_time = scheduled_end_time + INTERVAL '1 day'
                 WHERE booking_id = $1 AND scheduled_end_time IS NOT NULL`,
                [booking_id]
            );
        }

        await client.query('COMMIT');

        logActivity({
            actorUserId: req.user?.user_id,
            actorRole: req.user?.role,
            actionType: 'DAY_REVOKED',
            entityType: 'BOOKING',
            entityId: String(booking_id),
            details: { service_dates: targets.map(t => t.service_date), targets, reason, settlement_action: settlementAction, salary_reversed: salaryReversed, invoice_reversed: invoiceReversed, cancelled_unpaid_no_charge: cancelledUnpaid, skipped, extended_days: extendedDates.size, wallet_refunded: walletRefunded, applied_to_unpaid_invoices: appliedToUnpaid },
        }).catch(err => console.error('Activity log failed:', err));

        res.status(200).json({ status: 'success', data: { revoked, skipped, cancelled_unpaid: cancelledUnpaid, extended_days: extendedDates.size, wallet_refunded: walletRefunded, applied_to_unpaid_invoices: appliedToUnpaid } });
    } catch (error) {
        await client.query('ROLLBACK');
        console.error('Revoke days error:', error);
        res.status(500).json({ status: 'error', message: 'Failed to revoke selected day(s)' });
    } finally {
        client.release();
    }
};

// ─── Staff-scoped salary deletion (date / date-range) ─────────────────────────
// Lets an admin on the staff detail page undo already-credited daily salaries for
// one staff member across a date range, on any booking. Staff side ONLY — client
// invoices are untouched (use revokeDays for the both-sides reversal). Reuses
// reverseStaffSalary, so the original CREDIT rows stay as the audit trail.

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

// Accepts either an explicit list of dates (non-contiguous picks from the staff
// care timeline) or a from/to range. Returns the SQL predicate + params to append
// after the staff_profile_id ($1) param, or null if the input is invalid.
const parseSalaryDayFilter = ({ dates, from, to }) => {
    if (Array.isArray(dates) && dates.length > 0) {
        if (dates.length > 366 || !dates.every(d => ISO_DATE.test(d || ''))) return null;
        const unique = [...new Set(dates)].sort();
        return { clause: 'service_date = ANY($2::date[])', params: [unique], label: unique };
    }
    if (!ISO_DATE.test(from || '') || !ISO_DATE.test(to || '') || from > to) return null;
    return { clause: 'service_date BETWEEN $2 AND $3', params: [from, to], label: { from, to } };
};

/**
 * @route   GET /api/staff/:staff_profile_id/salary-days?from=YYYY-MM-DD&to=YYYY-MM-DD
 * @desc    Lists PAID daily salary rows for a staff member in the range (preview
 *          for the delete-salary modal).
 */
exports.listStaffPaidSalaryDays = async (req, res) => {
    const { staff_profile_id } = req.params;
    const filter = parseSalaryDayFilter({
        dates: req.query.dates ? String(req.query.dates).split(',') : null,
        from: req.query.from,
        to: req.query.to,
    });
    if (!filter) {
        return res.status(400).json({ status: 'error', message: 'Valid dates, or from/to (YYYY-MM-DD, from <= to), are required' });
    }
    try {
        const result = await db.query(
            `SELECT sda.attendance_id, sda.service_date::text AS service_date, sda.booking_id, b.booking_code,
                    sda.salary_amount, sda.shift_slot_id,
                    (SELECT COALESCE(ss.label, 'Shift ' || ss.shift_number) FROM booking_shift_slots ss
                      WHERE ss.shift_slot_id = sda.shift_slot_id) AS shift_label,
                    NULLIF(CONCAT_WS(' ', NULLIF(cp.honorific, ''), cp.full_name), '') AS client_name
             FROM staff_daily_attendance sda
             JOIN bookings b ON b.booking_id = sda.booking_id
             LEFT JOIN client_profiles cp ON cp.client_profile_id = b.client_id
             WHERE sda.staff_profile_id = $1
               AND sda.salary_status = 'PAID'
               AND sda.${filter.clause}
             ORDER BY sda.service_date, sda.booking_id`,
            [staff_profile_id, ...filter.params]
        );
        const total = result.rows.reduce((s, r) => s + Number(r.salary_amount || 0), 0);
        res.json({ status: 'success', data: { days: result.rows, total_amount: total } });
    } catch (error) {
        console.error('List staff paid salary days error:', error);
        res.status(500).json({ status: 'error', message: 'Failed to load paid salary days' });
    }
};

/**
 * @route   POST /api/staff/:staff_profile_id/salary-days/correct
 * @desc    Restate the salary on specific paid shifts of one staff member, across
 *          bookings, each with its own amount. All or nothing.
 * @body    items: [{ attendance_id, new_amount }], reason
 * @access  Private (BOOKING_CORRECT_AMOUNT)
 */
exports.correctStaffSalaryDays = async (req, res) => {
    const { staff_profile_id } = req.params;
    const { items, reason } = req.body;

    if (!Array.isArray(items) || items.length === 0 || items.length > 366) {
        return res.status(400).json({ status: 'error', message: 'Provide between 1 and 366 days to correct' });
    }
    const amountById = new Map(items.map(i => [String(i?.attendance_id), i?.new_amount]));
    if (amountById.size !== items.length
        || [...amountById.values()].some(v => v === '' || v === null || !Number.isFinite(Number(v)) || Number(v) < 0)) {
        return res.status(400).json({ status: 'error', message: 'Each day needs one amount of 0 or more' });
    }
    if (!reason || !String(reason).trim()) {
        return res.status(400).json({ status: 'error', message: 'A reason is required' });
    }

    const client = await db.pool.connect();
    try {
        await client.query('BEGIN');
        // Scoped to this staff member, so an id belonging to someone else is rejected.
        const rows = await client.query(
            `SELECT attendance_id, booking_id FROM staff_daily_attendance
             WHERE staff_profile_id = $1 AND attendance_id::text = ANY($2::text[])
             ORDER BY service_date, attendance_id
             FOR UPDATE`,
            [staff_profile_id, [...amountById.keys()]]
        );
        if (rows.rows.length !== amountById.size) {
            await client.query('ROLLBACK');
            return res.status(404).json({ status: 'error', message: 'Some of those days do not belong to this staff member' });
        }

        const actorName = await getDeciderName(req.user?.user_id);
        const appliedByBooking = new Map();
        const applied = [];
        for (const row of rows.rows) {
            const result = await correctSalaryAmount(client, {
                booking_id: row.booking_id, attendance_id: row.attendance_id,
                new_amount: amountById.get(String(row.attendance_id)), reason: String(reason).trim(),
                actorUserId: req.user?.user_id || null, actorName,
            });
            if (!result.changed) continue;
            applied.push(result);
            if (!appliedByBooking.has(row.booking_id)) appliedByBooking.set(row.booking_id, []);
            appliedByBooking.get(row.booking_id).push(result);
        }
        await client.query('COMMIT');

        for (const [booking_id, list] of appliedByBooking) logCorrections(req, booking_id, list);
        res.json({ status: 'success', data: { applied, net_delta: applied.reduce((s, a) => s + a.delta, 0) } });
    } catch (error) {
        await client.query('ROLLBACK');
        if (error.statusCode) {
            return res.status(error.statusCode).json({ status: 'error', message: error.message });
        }
        console.error('Correct staff salary days error:', error);
        res.status(500).json({ status: 'error', message: 'Failed to correct the salaries' });
    } finally {
        client.release();
    }
};

/**
 * @route   POST /api/staff/:staff_profile_id/salary-days/revoke
 * @desc    Reverses every PAID daily salary for the staff member in [from, to].
 *          Password-gated (re-enter own login password), reason required.
 * @body    from, to (YYYY-MM-DD), reason, password
 */
exports.revokeStaffSalaryRange = async (req, res) => {
    const { staff_profile_id } = req.params;
    const { dates, from, to, reason, password, attendance_ids } = req.body;

    // attendance_ids removes exactly those shifts (one of two on the same date); the
    // date/range forms remove every paid shift in the selection.
    let filter;
    if (Array.isArray(attendance_ids) && attendance_ids.length > 0) {
        const ids = [...new Set(attendance_ids.map(String))];
        filter = ids.length > 366 ? null
            : { clause: 'attendance_id::text = ANY($2::text[])', params: [ids], label: { attendance_ids: ids } };
    } else {
        filter = parseSalaryDayFilter({ dates, from, to });
    }
    if (!filter) {
        return res.status(400).json({ status: 'error', message: 'Valid dates, or from/to (YYYY-MM-DD, from <= to), are required' });
    }
    if (!reason || !reason.trim()) {
        return res.status(400).json({ status: 'error', message: 'A reason is required' });
    }
    if (!password) {
        return res.status(400).json({ status: 'error', message: 'Password confirmation is required' });
    }

    try {
        const userRes = await db.query('SELECT password_hash FROM users WHERE user_id = $1', [req.user.user_id]);
        if (userRes.rows.length === 0) {
            return res.status(401).json({ status: 'error', message: 'Could not verify your account' });
        }
        if (!(await bcrypt.compare(password, userRes.rows[0].password_hash))) {
            return res.status(401).json({ status: 'error', message: 'Incorrect password' });
        }
    } catch (error) {
        console.error('Staff salary revoke password verification error:', error);
        return res.status(500).json({ status: 'error', message: 'Failed to verify password' });
    }

    const client = await db.pool.connect();
    try {
        await client.query('BEGIN');

        const rows = await client.query(
            `SELECT attendance_id, booking_id, service_date::text AS service_date, salary_amount
             FROM staff_daily_attendance
             WHERE staff_profile_id = $1 AND salary_status = 'PAID'
               AND ${filter.clause}
             ORDER BY service_date
             FOR UPDATE`,
            [staff_profile_id, ...filter.params]
        );

        if (rows.rows.length === 0) {
            await client.query('ROLLBACK');
            return res.status(400).json({ status: 'error', message: 'No paid salary days found in the selected range' });
        }

        const decidedByName = await getDeciderName(req.user?.user_id);
        let totalReversed = 0;

        for (const att of rows.rows) {
            const reversalTransactionId = await reverseStaffSalary(client, {
                staff_profile_id,
                booking_id: att.booking_id,
                amount: att.salary_amount,
                notes: `Reversal of ${att.service_date} salary — ${reason}`,
                work_date: att.service_date
            });
            await client.query(
                `UPDATE staff_daily_attendance
                 SET salary_status = 'REVOKED',
                     reversal_transaction_id = $1,
                     revoked_at = NOW(),
                     revoked_by_user_id = $2,
                     revoked_by_name = $3,
                     revoke_reason = $4,
                     updated_at = NOW()
                 WHERE attendance_id = $5`,
                [reversalTransactionId, req.user?.user_id || null, decidedByName, reason, att.attendance_id]
            );
            totalReversed += Number(att.salary_amount || 0);
        }

        await client.query('COMMIT');

        logActivity({
            actorUserId: req.user?.user_id,
            actorRole: req.user?.role,
            actionType: 'STAFF_SALARY_REVOKED',
            entityType: 'STAFF',
            entityId: String(staff_profile_id),
            details: { selection: filter.label, reason, days_reversed: rows.rows.length, total_amount: totalReversed, service_dates: rows.rows.map(r => r.service_date) },
        }).catch(err => console.error('Activity log failed:', err));

        res.json({ status: 'success', data: { days_reversed: rows.rows.length, total_amount: totalReversed } });
    } catch (error) {
        await client.query('ROLLBACK');
        console.error('Revoke staff salary range error:', error);
        res.status(500).json({ status: 'error', message: 'Failed to delete salaries for the selected range' });
    } finally {
        client.release();
    }
};

// ─── LIVE_IN: mark absent + revoke salary (date list / range) ──────────────────
// LIVE_IN staff are auto-paid every day by the nightly cron, so an admin never marks
// them present — they only step in for the exceptions. This is that exception tool:
// for each selected date it marks the staff member ABSENT and takes back any salary
// already paid for it. Staff side only; the client invoice is left alone.

const expandDateSelection = ({ dates, from, to }) => {
    if (Array.isArray(dates) && dates.length > 0) {
        if (dates.length > 366 || !dates.every(d => ISO_DATE.test(d || ''))) return null;
        return [...new Set(dates)].sort();
    }
    if (!ISO_DATE.test(from || '') || !ISO_DATE.test(to || '') || from > to) return null;
    const out = [];
    for (let d = new Date(`${from}T00:00:00Z`); d <= new Date(`${to}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + 1)) {
        out.push(d.toISOString().slice(0, 10));
        if (out.length > 366) return null;
    }
    return out;
};

/**
 * @route   POST /api/bookings/:booking_id/attendance/absent-range
 * @desc    LIVE_IN only. Marks the assignment's staff member ABSENT for each selected
 *          date and reverses any salary already paid for it. Dates outside the
 *          assignment's service span, and days already marked absent / skipped /
 *          revoked, are reported back in `skipped` rather than failing the request.
 * @access  Private (ATTENDANCE_MARK_ABSENT)
 * @body    assignment_id, dates[] or from/to (YYYY-MM-DD), reason (required)
 */
exports.markAbsentRange = async (req, res) => {
    const { booking_id } = req.params;
    const { assignment_id, dates, from, to, reason } = req.body;

    const selected = expandDateSelection({ dates, from, to });
    if (!assignment_id) {
        return res.status(400).json({ status: 'error', message: 'assignment_id is required' });
    }
    if (!selected) {
        return res.status(400).json({ status: 'error', message: 'Valid dates, or from/to (YYYY-MM-DD, from <= to, max 366 days), are required' });
    }
    if (!reason || !reason.trim()) {
        return res.status(400).json({ status: 'error', message: 'A reason is required' });
    }

    const client = await db.pool.connect();
    try {
        await client.query('BEGIN');

        const bookingRes = await client.query(
            `SELECT booking_id, service_model FROM bookings WHERE booking_id = $1 FOR UPDATE`,
            [booking_id]
        );
        if (bookingRes.rows.length === 0) {
            await client.query('ROLLBACK');
            return res.status(404).json({ status: 'error', message: 'Booking not found' });
        }
        if (bookingRes.rows[0].service_model !== 'LIVE_IN') {
            await client.query('ROLLBACK');
            return res.status(400).json({ status: 'error', message: 'Mark absent + revoke salary is only available for LIVE_IN bookings' });
        }

        const assignmentRes = await client.query(
            `SELECT assignment_id, staff_profile_id,
                    service_start_date::text AS service_start_date,
                    service_end_date::text AS service_end_date
             FROM booking_staff_assignments
             WHERE assignment_id = $1 AND booking_id = $2`,
            [assignment_id, booking_id]
        );
        if (assignmentRes.rows.length === 0) {
            await client.query('ROLLBACK');
            return res.status(404).json({ status: 'error', message: 'Assignment not found for this booking' });
        }
        const assignment = assignmentRes.rows[0];

        const decidedByName = await getDeciderName(req.user?.user_id);
        const marked = [];
        const skipped = [];
        let totalReversed = 0;

        for (const service_date of selected) {
            if (assignment.service_start_date && service_date < assignment.service_start_date) {
                skipped.push({ service_date, reason: 'Before this staff member started' });
                continue;
            }
            if (assignment.service_end_date && service_date > assignment.service_end_date) {
                skipped.push({ service_date, reason: 'After this staff member left' });
                continue;
            }

            const existingRes = await client.query(
                `SELECT attendance_id, attendance_status, salary_status, salary_amount
                 FROM staff_daily_attendance
                 WHERE assignment_id = $1 AND service_date = $2 AND reschedule_id IS NULL
                 FOR UPDATE`,
                [assignment_id, service_date]
            );
            const existing = existingRes.rows[0] || null;

            if (existing && (existing.salary_status === 'SKIPPED' || existing.salary_status === 'REVOKED')) {
                skipped.push({ service_date, reason: `Already ${existing.salary_status.toLowerCase()}` });
                continue;
            }

            if (existing && existing.salary_status === 'PAID') {
                const amount = Number(existing.salary_amount || 0);
                let reversalTransactionId = null;
                if (amount > 0) {
                    reversalTransactionId = await reverseStaffSalary(client, {
                        staff_profile_id: assignment.staff_profile_id,
                        booking_id,
                        amount,
                        notes: `Reversal of ${service_date} salary — marked absent: ${reason.trim()}`,
                        work_date: service_date
                    });
                }
                await client.query(
                    `UPDATE staff_daily_attendance
                     SET attendance_status = 'ABSENT',
                         salary_status = 'REVOKED',
                         reversal_transaction_id = $1,
                         revoked_at = NOW(),
                         revoked_by_user_id = $2,
                         revoked_by_name = $3,
                         revoke_reason = $4,
                         notes = $4,
                         updated_at = NOW()
                     WHERE attendance_id = $5`,
                    [reversalTransactionId, req.user?.user_id || null, decidedByName, reason.trim(), existing.attendance_id]
                );
                totalReversed += amount;
                marked.push({ service_date, salary_reversed: amount });
                continue;
            }

            // No row yet, or a PENDING one — nothing was paid, so just record the absence.
            await applyAttendanceException(client, {
                booking_id, assignment_id, service_date, shift_slot_id: null,
                attendance_status: 'ABSENT', notes: reason.trim(),
                deciderUserId: req.user?.user_id, deciderName: decidedByName,
            });
            marked.push({ service_date, salary_reversed: 0 });
        }

        await client.query('COMMIT');

        if (marked.length > 0) {
            logActivity({
                actorUserId: req.user?.user_id,
                actorRole: req.user?.role,
                actionType: 'STAFF_MARKED_ABSENT',
                entityType: 'BOOKING',
                entityId: String(booking_id),
                details: { assignment_id, reason: reason.trim(), service_dates: marked.map(m => m.service_date), total_salary_reversed: totalReversed },
            }).catch(err => console.error('Activity log failed:', err));
        }

        res.json({ status: 'success', data: { marked, skipped, total_salary_reversed: totalReversed } });
    } catch (error) {
        await client.query('ROLLBACK');
        if (error.statusCode) {
            return res.status(error.statusCode).json({ status: 'error', message: error.message });
        }
        console.error('Mark absent range error:', error);
        res.status(500).json({ status: 'error', message: 'Failed to mark the selected days absent' });
    } finally {
        client.release();
    }
};

// ─── Amount corrections ───────────────────────────────────────────────────────
// Restating a wrong figure on an already-decided day. Distinct from revokeDays
// above: a revoke cancels the day and hands the money back under a settlement
// choice; a correction keeps the day and moves only the difference. See
// services/amountCorrections.js for why it posts a delta rather than reversing.

const logCorrections = (req, booking_id, applied) => {
    if (applied.length === 0) return;
    logActivity({
        actorUserId: req.user?.user_id,
        actorRole: req.user?.role,
        actionType: 'AMOUNT_CORRECTED',
        entityType: 'BOOKING',
        entityId: String(booking_id),
        details: {
            booking_id,
            corrections: applied,
            service_dates: applied.map(a => a.service_date),
            net_delta: applied.reduce((sum, a) => sum + a.delta, 0),
        },
    }).catch(err => console.error('Activity log failed:', err));
};

/**
 * @route   PATCH /api/bookings/:booking_id/invoices/:service_date/amount
 * @desc    Restate one day's client invoice amount. Body: { new_amount, reason,
 *          daily_invoice_id? } — daily_invoice_id picks one staff member's share
 *          on a day invoiced per assignment; omit it for an ordinary day.
 * @access  Private (BOOKING_CORRECT_AMOUNT)
 */
exports.correctInvoiceAmountForDay = async (req, res) => {
    const { booking_id, service_date } = req.params;
    const { new_amount, reason, daily_invoice_id } = req.body;

    const client = await db.pool.connect();
    try {
        await client.query('BEGIN');
        const actorName = await getDeciderName(req.user?.user_id);
        const result = await correctInvoiceAmount(client, {
            booking_id, service_date, daily_invoice_id: daily_invoice_id || null, new_amount, reason,
            actorUserId: req.user?.user_id || null, actorName,
        });
        await client.query('COMMIT');

        if (result.changed) logCorrections(req, booking_id, [result]);
        res.status(200).json({ status: 'success', data: result });
    } catch (error) {
        await client.query('ROLLBACK');
        if (error.statusCode) {
            return res.status(error.statusCode).json({ status: 'error', message: error.message });
        }
        console.error('Correct invoice amount error:', error);
        res.status(500).json({ status: 'error', message: 'Failed to correct the invoice amount' });
    } finally {
        client.release();
    }
};

/**
 * @route   PATCH /api/bookings/:booking_id/attendance/:attendance_id/amount
 * @desc    Restate one day's staff salary amount. Body: { new_amount, reason }
 * @access  Private (BOOKING_CORRECT_AMOUNT)
 */
exports.correctSalaryAmountForDay = async (req, res) => {
    const { booking_id, attendance_id } = req.params;
    const { new_amount, reason } = req.body;

    const client = await db.pool.connect();
    try {
        await client.query('BEGIN');
        const actorName = await getDeciderName(req.user?.user_id);
        const result = await correctSalaryAmount(client, {
            booking_id, attendance_id, new_amount, reason,
            actorUserId: req.user?.user_id || null, actorName,
        });
        await client.query('COMMIT');

        if (result.changed) logCorrections(req, booking_id, [result]);
        res.status(200).json({ status: 'success', data: result });
    } catch (error) {
        await client.query('ROLLBACK');
        if (error.statusCode) {
            return res.status(error.statusCode).json({ status: 'error', message: error.message });
        }
        console.error('Correct salary amount error:', error);
        res.status(500).json({ status: 'error', message: 'Failed to correct the salary amount' });
    } finally {
        client.release();
    }
};

/**
 * @route   POST /api/bookings/:booking_id/corrections/bulk
 * @desc    Restate a run of days at once — the case this feature exists for, where
 *          the cron billed at the wrong rate for a week before anyone noticed.
 *          Body: { target: 'INVOICE'|'SALARY'|'BOTH',
 *                  service_dates?: ['YYYY-MM-DD', ...]  OR  from_date + to_date,
 *                  invoice_amount?, salary_amount?, staff_profile_id?, reason }
 *          Takes either an explicit list of dates (what the timeline's day-picker
 *          sends — the days needing a fix are not always contiguous) or a plain
 *          range. Every day lands in ONE transaction: a booking is never left half
 *          corrected. Days that aren't in a correctable state are reported back
 *          as skipped rather than failing the batch.
 * @access  Private (BOOKING_CORRECT_AMOUNT)
 */
exports.correctAmountsBulk = async (req, res) => {
    const { booking_id } = req.params;
    const { target, from_date, to_date, service_dates, invoice_amount, salary_amount, staff_profile_id, reason } = req.body;

    if (!['INVOICE', 'SALARY', 'BOTH'].includes(target)) {
        return res.status(400).json({ status: 'error', message: "target must be 'INVOICE', 'SALARY' or 'BOTH'" });
    }
    const explicitDates = Array.isArray(service_dates) && service_dates.length > 0
        ? [...new Set(service_dates.map(d => String(d).slice(0, 10)))].sort()
        : null;
    if (!explicitDates && (!from_date || !to_date || from_date > to_date)) {
        return res.status(400).json({ status: 'error', message: 'Provide service_dates, or a from_date/to_date range with from_date no later than to_date' });
    }
    if (!reason || !reason.trim()) {
        return res.status(400).json({ status: 'error', message: 'A reason is required' });
    }
    const wantsInvoice = target === 'INVOICE' || target === 'BOTH';
    const wantsSalary  = target === 'SALARY'  || target === 'BOTH';
    if (wantsInvoice && (invoice_amount === undefined || invoice_amount === null || invoice_amount === '')) {
        return res.status(400).json({ status: 'error', message: 'invoice_amount is required for this target' });
    }
    if (wantsSalary && (salary_amount === undefined || salary_amount === null || salary_amount === '')) {
        return res.status(400).json({ status: 'error', message: 'salary_amount is required for this target' });
    }

    const client = await db.pool.connect();
    try {
        await client.query('BEGIN');
        const actorName = await getDeciderName(req.user?.user_id);
        const applied = [];
        const skipped = [];
        const unchanged = [];

        if (wantsInvoice) {
            const daysRes = await client.query(
                `SELECT service_date::text AS service_date, status, assignment_id
                 FROM booking_daily_invoices
                 WHERE booking_id = $1
                   AND ($2::date[] IS NOT NULL AND service_date = ANY($2::date[])
                        OR $2::date[] IS NULL AND service_date BETWEEN $3::date AND $4::date)
                   AND shift_slot_id IS NULL AND reschedule_id IS NULL
                 ORDER BY service_date`,
                [booking_id, explicitDates, from_date || null, to_date || null]
            );
            for (const day of daysRes.rows) {
                // A day split per staff member holds one invoice per share — one
                // bulk amount can't apply to each of them, so those are corrected
                // individually from the day view instead.
                if (day.assignment_id) {
                    if (!skipped.some(s => s.service_date === day.service_date && s.target_type === 'INVOICE')) {
                        skipped.push({ service_date: day.service_date, target_type: 'INVOICE', why: 'invoiced per staff member — correct each share from the day view' });
                    }
                    continue;
                }
                if (day.status !== 'INVOICED') {
                    skipped.push({ service_date: day.service_date, target_type: 'INVOICE', why: `status is ${day.status}` });
                    continue;
                }
                const result = await correctInvoiceAmount(client, {
                    booking_id, service_date: day.service_date, new_amount: invoice_amount,
                    reason, actorUserId: req.user?.user_id || null, actorName,
                });
                (result.changed ? applied : unchanged).push(result);
            }
        }

        if (wantsSalary) {
            const rowsRes = await client.query(
                `SELECT attendance_id, service_date::text AS service_date, salary_status
                 FROM staff_daily_attendance
                 WHERE booking_id = $1
                   AND ($2::date[] IS NOT NULL AND service_date = ANY($2::date[])
                        OR $2::date[] IS NULL AND service_date BETWEEN $3::date AND $4::date)
                   AND ($5::uuid IS NULL OR staff_profile_id = $5::uuid)
                 ORDER BY service_date`,
                [booking_id, explicitDates, from_date || null, to_date || null, staff_profile_id || null]
            );
            for (const row of rowsRes.rows) {
                if (row.salary_status !== 'PAID') {
                    skipped.push({ service_date: row.service_date, target_type: 'SALARY', why: `salary is ${row.salary_status}` });
                    continue;
                }
                const result = await correctSalaryAmount(client, {
                    booking_id, attendance_id: row.attendance_id, new_amount: salary_amount,
                    reason, actorUserId: req.user?.user_id || null, actorName,
                });
                (result.changed ? applied : unchanged).push(result);
            }
        }

        if (applied.length === 0) {
            await client.query('ROLLBACK');
            return res.status(400).json({
                status: 'error',
                message: skipped.length > 0
                    ? `Nothing was corrected. ${skipped.map(s => `${s.service_date} (${s.target_type.toLowerCase()}): ${s.why}`).join('; ')}.`
                    : 'Nothing to correct in that range — the days are already at that amount.',
                data: { skipped, unchanged },
            });
        }

        await client.query('COMMIT');
        logCorrections(req, booking_id, applied);

        res.status(200).json({
            status: 'success',
            data: {
                applied, skipped, unchanged,
                net_delta: applied.reduce((sum, a) => sum + a.delta, 0),
            },
        });
    } catch (error) {
        await client.query('ROLLBACK');
        if (error.statusCode) {
            return res.status(error.statusCode).json({ status: 'error', message: error.message });
        }
        console.error('Bulk correction error:', error);
        res.status(500).json({ status: 'error', message: 'Failed to correct the selected days' });
    } finally {
        client.release();
    }
};

/**
 * @route   GET /api/bookings/:booking_id/corrections
 * @desc    Every amount correction made against this booking, newest first.
 * @access  Private (VIEW_BOOKINGS)
 */
exports.getBookingCorrections = async (req, res) => {
    const { booking_id } = req.params;
    try {
        const rows = await getCorrectionsForBooking(db, booking_id);
        res.status(200).json({ status: 'success', data: rows });
    } catch (error) {
        console.error('Get booking corrections error:', error);
        res.status(500).json({ status: 'error', message: 'Failed to fetch corrections' });
    }
};

// ─── Reopen an accidentally skipped day ───────────────────────────────────────
// See services/reopenDecisions.js for the rules (SKIPPED only, no money moves,
// delete-vs-PENDING depending on whether the nightly cron has run for the date).

async function handleReopen(req, res, { kind, run }) {
    const { booking_id } = req.params;
    const client = await db.pool.connect();
    try {
        await client.query('BEGIN');
        const result = await run(client);
        await client.query('COMMIT');

        logActivity({
            actorUserId: req.user?.user_id,
            actorRole: req.user?.role,
            actionType: kind === 'SALARY' ? 'STAFF_SALARY_REOPENED' : 'DAILY_INVOICE_REOPENED',
            entityType: 'BOOKING',
            entityId: String(booking_id),
            details: {
                service_date: result.previous.service_date,
                reason: result.reason,
                mode: result.mode,
                // The row exactly as it was, so the reopen itself can be put back by hand.
                previous: result.previous,
            },
        }).catch(err => console.error('Activity log failed:', err));

        res.status(200).json({
            status: 'success',
            message: result.mode === 'DELETED'
                ? 'Day reopened — it will be handled as if it had never been decided'
                : 'Day reopened — it is waiting for a decision again',
            data: { mode: result.mode, record: result.attendance || result.invoice || null },
        });
    } catch (error) {
        await client.query('ROLLBACK');
        if (error.statusCode) {
            return res.status(error.statusCode).json({ status: 'error', message: error.message });
        }
        console.error(`Reopen ${kind.toLowerCase()} day error:`, error);
        res.status(500).json({ status: 'error', message: 'Failed to reopen the day' });
    } finally {
        client.release();
    }
}

/**
 * @route   POST /api/bookings/:booking_id/attendance/:attendance_id/reopen
 * @desc    Puts a SKIPPED staff salary day (skip / absent / on leave / left without
 *          notice / waived) back to undecided. Body: { reason }
 * @access  Private (ATTENDANCE_REOPEN_DAY)
 */
exports.reopenSalaryDay = (req, res) => handleReopen(req, res, {
    kind: 'SALARY',
    run: (client) => reopenSalaryDay(client, {
        booking_id: req.params.booking_id,
        attendance_id: req.params.attendance_id,
        reason: req.body?.reason,
    }),
});

/**
 * @route   POST /api/bookings/:booking_id/invoices/day/:daily_invoice_id/reopen
 * @desc    Puts a SKIPPED client day/shift invoice back to undecided. Body: { reason }
 * @access  Private (INVOICE_REOPEN_DAY)
 */
exports.reopenInvoiceDay = (req, res) => handleReopen(req, res, {
    kind: 'INVOICE',
    run: (client) => reopenInvoiceDay(client, {
        booking_id: req.params.booking_id,
        daily_invoice_id: req.params.daily_invoice_id,
        reason: req.body?.reason,
    }),
});

// Internal helpers reused by dailyDraftController.js's day-draft confirm flow —
// not HTTP handlers themselves, see the doc comments above each for contract details.
exports._internal = {
    applyAttendanceTime,
    applyPartialAttendanceTime,
    applyAttendanceException,
    applyAttendancePresentFlat,
    applySalaryDecision,
    settleBoundaryPay,
    applyBackdatedSwapPay,
    boundaryDatesFor,
    getDeciderName,
    EXCEPTION_ACTION_TYPES,
};
