// services/reopenDecisions.js
//
// Undoes an accidental "skip" on one day: a staff member's salary (Skip, Absent,
// On Leave, Left Without Notice, Waive, or an unticked day in the assign-staff
// pay calendar) or a client's day/shift invoice (Skip, Waive). Both only ever
// apply to SKIPPED rows — no money moved when the day was skipped, so none moves
// when it is reopened. PAID/INVOICED days go through Revoke or Correct instead;
// REVOKED days stay final because their reversal transactions are the audit trail.
//
// How a row is reopened depends on whether the nightly cron (23:59 Asia/Colombo,
// cron/dailyInvoicing.js) has already run for that date:
//
//   - Date is today or later and nothing worth keeping is on the row: the row is
//     DELETED. The cron treats ANY existing row as "already decided" and leaves the
//     day alone, so leaving a PENDING row behind would silently stop tonight's
//     automatic pay/invoice. With no row the day is exactly as if never touched.
//   - Otherwise (a past date, logged in/out times, a makeup shift, or money
//     allocations hanging off it): the row goes back to PENDING in place and is
//     decided again through the normal day-detail flows.
//
// The full row as it was is returned (and logged by the caller) so a reopen can
// itself be put back by hand if it was the mistake.

// Same as services/scheduledActions.getBusinessDate — inlined because that module
// requires dailyAttendanceController at load time, which requires this one.
const getBusinessDate = async (client) => (
    await client.query(`SELECT (DATE(NOW() AT TIME ZONE 'Asia/Colombo'))::text AS d`)
).rows[0].d;

const CLOSED_BOOKING_STATUSES = ['COMPLETED', 'TERMINATED', 'CANCELLED'];

const fail = (statusCode, message) => {
    const err = new Error(message);
    err.statusCode = statusCode;
    return err;
};

async function lockOpenBooking(client, booking_id) {
    const res = await client.query(
        `SELECT booking_id, booking_code, status, service_model FROM bookings WHERE booking_id = $1 FOR UPDATE`,
        [booking_id]
    );
    const booking = res.rows[0];
    if (!booking) throw fail(404, 'Booking not found');
    if (CLOSED_BOOKING_STATUSES.includes(booking.status)) {
        throw fail(409, `This booking is ${booking.status.toLowerCase()} — its days can no longer be reopened`);
    }
    return booking;
}

function requireReason(reason) {
    if (!reason || !String(reason).trim()) throw fail(400, 'A reason is required');
    return String(reason).trim();
}

/**
 * Reopens a SKIPPED staff salary day. Returns { mode: 'DELETED'|'PENDING', previous, attendance }.
 */
async function reopenSalaryDay(client, { booking_id, attendance_id, reason }) {
    const why = requireReason(reason);
    await lockOpenBooking(client, booking_id);

    const rowRes = await client.query(
        `SELECT * FROM staff_daily_attendance WHERE attendance_id = $1 AND booking_id = $2 FOR UPDATE`,
        [attendance_id, booking_id]
    );
    const row = rowRes.rows[0];
    if (!row) throw fail(404, 'Attendance record not found for this booking');

    if (row.salary_status !== 'SKIPPED') {
        const hint = row.salary_status === 'PAID'
            ? ' — use Revoke to undo a paid day, or Correct to change its amount'
            : row.salary_status === 'PENDING' ? ' — it is already open' : '';
        throw fail(409, `Only a skipped day can be reopened; this one is ${row.salary_status.toLowerCase()}${hint}`);
    }
    if (row.salary_transaction_id) {
        throw fail(409, 'This day has a salary payment attached and cannot be reopened');
    }
    if (row.leave_request_id) {
        throw fail(409, 'This day is linked to a staff leave request — cancel or edit the leave from Staff Leaves instead');
    }

    // An absent shift that a different staff member covered (same-day reschedule).
    // Reopening the no-show's day would put two people on one shift.
    if (row.shift_slot_id && !row.reschedule_id) {
        const coverRes = await client.query(
            `SELECT 1 FROM shift_reschedules
             WHERE booking_id = $1 AND shift_slot_id = $2 AND original_date = $3 AND status = 'ACTIVE'
             LIMIT 1`,
            [booking_id, row.shift_slot_id, row.service_date]
        );
        if (coverRes.rows.length > 0) {
            throw fail(409, 'This shift has been covered or rescheduled — cancel that reschedule first, then reopen the day');
        }
    }

    const correctionRes = await client.query(
        `SELECT 1 FROM booking_amount_corrections WHERE attendance_id = $1 LIMIT 1`,
        [attendance_id]
    );

    const businessDate = await getBusinessDate(client);
    const serviceDate = (await client.query(`SELECT $1::date::text AS d`, [row.service_date])).rows[0].d;
    const hasLoggedTimes = Boolean(row.in_time || row.out_time);
    const canDelete = serviceDate >= businessDate
        && !hasLoggedTimes
        && !row.reschedule_id
        && correctionRes.rows.length === 0;

    const previous = { ...row, service_date: serviceDate };

    if (canDelete) {
        await client.query(`DELETE FROM staff_daily_attendance WHERE attendance_id = $1`, [attendance_id]);
        return { mode: 'DELETED', previous, attendance: null, reason: why };
    }

    const updated = await client.query(
        `UPDATE staff_daily_attendance
         SET salary_status = 'PENDING',
             salary_amount = NULL,
             attendance_status = 'PRESENT',
             decided_by_user_id = NULL,
             decided_by_name = NULL,
             decided_at = NULL,
             notes = NULL,
             updated_at = NOW()
         WHERE attendance_id = $1
         RETURNING *`,
        [attendance_id]
    );
    return { mode: 'PENDING', previous, attendance: updated.rows[0], reason: why };
}

/**
 * Reopens a SKIPPED client invoice day (or shift / staff share / makeup shift).
 * Returns { mode: 'DELETED'|'PENDING', previous, invoice }.
 */
async function reopenInvoiceDay(client, { booking_id, daily_invoice_id, reason }) {
    const why = requireReason(reason);
    await lockOpenBooking(client, booking_id);

    const rowRes = await client.query(
        `SELECT * FROM booking_daily_invoices WHERE daily_invoice_id = $1 AND booking_id = $2 FOR UPDATE`,
        [daily_invoice_id, booking_id]
    );
    const row = rowRes.rows[0];
    if (!row) throw fail(404, 'Invoice record not found for this booking');

    if (row.status !== 'SKIPPED') {
        const hint = row.status === 'INVOICED'
            ? ' — use Revoke to undo an invoiced day, or Correct to change its amount'
            : row.status === 'PENDING' ? ' — it is already open' : '';
        throw fail(409, `Only a skipped invoice can be reopened; this one is ${row.status.toLowerCase()}${hint}`);
    }
    if (row.transaction_id) {
        throw fail(409, 'This day has a charge attached and cannot be reopened');
    }

    // A day is billed whole OR split per staff member, never both. Reopening one
    // shape while the other is already invoiced would only leave a row that can
    // never be confirmed.
    if (!row.shift_slot_id && !row.reschedule_id) {
        const clashRes = await client.query(
            `SELECT 1 FROM booking_daily_invoices
             WHERE booking_id = $1 AND service_date = $2 AND daily_invoice_id <> $3
               AND shift_slot_id IS NULL AND reschedule_id IS NULL AND status = 'INVOICED'
               AND (($4::uuid IS NULL AND assignment_id IS NOT NULL) OR ($4::uuid IS NOT NULL AND assignment_id IS NULL))
             LIMIT 1`,
            [booking_id, row.service_date, daily_invoice_id, row.assignment_id]
        );
        if (clashRes.rows.length > 0) {
            throw fail(409, row.assignment_id
                ? 'This day is already invoiced as a whole day — a staff member\'s share of it can\'t be reopened'
                : 'This day is already invoiced per staff member — the whole-day invoice can\'t be reopened');
        }
    }

    const linkedRes = await client.query(
        `SELECT
            EXISTS (SELECT 1 FROM daily_invoice_payments WHERE daily_invoice_id = $1) AS has_payments,
            EXISTS (SELECT 1 FROM booking_amount_corrections WHERE daily_invoice_id = $1) AS has_corrections`,
        [daily_invoice_id]
    );
    const { has_payments, has_corrections } = linkedRes.rows[0];

    const businessDate = await getBusinessDate(client);
    const serviceDate = (await client.query(`SELECT $1::date::text AS d`, [row.service_date])).rows[0].d;
    const canDelete = serviceDate >= businessDate
        && !row.reschedule_id
        && !has_payments
        && !has_corrections;

    const previous = { ...row, service_date: serviceDate };

    if (canDelete) {
        await client.query(`DELETE FROM booking_daily_invoices WHERE daily_invoice_id = $1`, [daily_invoice_id]);
        return { mode: 'DELETED', previous, invoice: null, reason: why };
    }

    const updated = await client.query(
        `UPDATE booking_daily_invoices
         SET status = 'PENDING',
             amount = NULL,
             decided_by_user_id = NULL,
             decided_by_name = NULL,
             decided_at = NULL,
             notes = NULL,
             updated_at = NOW()
         WHERE daily_invoice_id = $1
         RETURNING *`,
        [daily_invoice_id]
    );
    return { mode: 'PENDING', previous, invoice: updated.rows[0], reason: why };
}

module.exports = { reopenSalaryDay, reopenInvoiceDay };
