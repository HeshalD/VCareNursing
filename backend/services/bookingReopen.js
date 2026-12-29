// services/bookingReopen.js
//
// Reopens a booking that was completed or terminated by mistake. It comes back PAUSED from its last
// care day, never ACTIVE: nothing is billed or paid until someone resumes it with a staff member,
// and the resume screen decides the days in between one by one.
//
// Not undone: money settled at closing (refunded, forfeited or left in the wallet), the termination
// record, and the staff assignments, which stay closed so nobody is put back on duty by itself.

const { httpError } = require('./closedBookings');

const ALLOWED_STATUSES = ['COMPLETED', 'TERMINATED'];
const ALLOWED_MODELS = ['LIVE_IN', 'SHIFT_BASED'];

async function previewReopen(client, { booking_id, lock = false }) {
    const booking = (await client.query(
        `SELECT booking_id, booking_code, status, service_model, start_date::text AS start_date, actual_end_time,
                actual_end_time::date::text AS end_date
         FROM bookings WHERE booking_id = $1 ${lock ? 'FOR UPDATE' : ''}`, [booking_id]
    )).rows[0];
    if (!booking) throw httpError(404, 'Booking not found');

    const blocks = [];
    if (!ALLOWED_STATUSES.includes(booking.status)) blocks.push(`Only a completed or terminated booking can be reopened (this one is ${booking.status.toLowerCase()}).`);
    if (!ALLOWED_MODELS.includes(booking.service_model)) blocks.push('Only live-in and shift-based bookings can be reopened. For another visit, create a new booking.');

    const lastAssigned = (await client.query(
        `SELECT MAX(service_end_date)::text AS d FROM booking_staff_assignments WHERE booking_id = $1 AND status = 'COMPLETED'`, [booking_id]
    )).rows[0].d;
    const openPause = (await client.query(
        `SELECT pause_id, paused_date::text AS paused_date FROM booking_pauses
         WHERE booking_id = $1 AND resumed_at IS NULL ORDER BY paused_at DESC LIMIT 1`, [booking_id]
    )).rows[0] || null;
    // What was done with leftover money at closing. Shown, never reversed.
    const settlements = (await client.query(
        `SELECT amount, category::text AS category, created_at FROM transactions
         WHERE booking_id = $1 AND notes LIKE '%Settlement action:%' ORDER BY created_at DESC`, [booking_id]
    )).rows.map((r) => ({
        amount: Number(r.amount), at: r.created_at,
        action: r.category === 'CLIENT_REFUND' ? 'BANK_REFUND' : r.category === 'SETTLEMENT_FORFEITURE' ? 'NO_REFUND' : 'WALLET_DEPOSIT',
    }));

    return {
        ok: blocks.length === 0, blocks, settlements,
        booking: { booking_id, booking_code: booking.booking_code, status: booking.status, service_model: booking.service_model, end_date: booking.end_date },
        paused_from: openPause?.paused_date || lastAssigned || booking.end_date || booking.start_date,
        already_paused: Boolean(openPause),
        actual_end_time: booking.actual_end_time,
    };
}

async function applyReopen(client, { booking_id, reason, expected_status = null, user_id, userName }) {
    const why = String(reason || '').trim();
    if (!why) throw httpError(400, 'A reason is required');
    const preview = await previewReopen(client, { booking_id, lock: true });
    if (expected_status && preview.booking.status !== expected_status) {
        throw httpError(409, 'This booking changed since you opened it. Reload the page and try again.');
    }
    if (!preview.ok) throw httpError(409, preview.blocks[0]);

    if (preview.booking.service_model === 'SHIFT_BASED') {
        // A normal pause closes the shift pattern, but closing a booking leaves it open. Close it now,
        // so resuming goes through the usual "set up shifts" step instead of finding a stale pattern.
        const { closeActivePatternForPause } = require('./shiftPatternService');
        await closeActivePatternForPause(client, booking_id, preview.paused_from);
    }
    await client.query(
        `UPDATE bookings SET status = 'PAUSED', actual_end_time = NULL, assigned_staff_id = NULL WHERE booking_id = $1`, [booking_id]
    );
    if (!preview.already_paused) {
        await client.query(
            `INSERT INTO booking_pauses (booking_id, paused_date, reason, paused_by, paused_by_name) VALUES ($1, $2, $3, $4, $5)`,
            [booking_id, preview.paused_from, `Booking reopened: ${why}`, user_id || null, userName || null]
        );
    }
    return preview;
}

module.exports = { previewReopen, applyReopen };
