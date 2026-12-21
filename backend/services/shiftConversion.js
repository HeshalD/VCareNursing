// services/shiftConversion.js
// Converting an already-staffed LIVE_IN/VISITING booking to SHIFT_BASED. Changing
// service_model alone is not enough: assignments, attendance and daily invoices
// carry no shift_slot_id, so the shift-based screens cannot see them (BK-00408).
// This creates the shift pattern, staffs every slot and links the history to it.
// DB mutation only — the caller owns the transaction on `client`.

const { createShiftPattern } = require('./shiftPatternService');
const { getBusinessDate, toDateStr, isFutureDate } = require('./scheduledActions');
const { conflictThreshold } = require('./staffAvailability');
const { normalizeRepeatDays } = require('./repeatDays');

const fail = (message, statusCode = 400) => Object.assign(new Error(message), { statusCode });

// Unconfirmed day drafts were built for the old service model (wrong or missing shift ids).
const discardDayDrafts = (client, booking_id) =>
    client.query(`DELETE FROM booking_day_drafts WHERE booking_id = $1`, [booking_id]);

// Assignments that are on the booking right now (or queued to start).
const getCurrentAssignments = async (client, booking_id) => {
    const res = await client.query(
        `SELECT a.assignment_id, a.staff_profile_id, a.daily_rate, a.status, sp.full_name, sp.staff_code
         FROM booking_staff_assignments a
         JOIN staff_profiles sp ON sp.staff_profile_id = a.staff_profile_id
         WHERE a.booking_id = $1 AND a.status IN ('ACTIVE', 'SCHEDULED')
         ORDER BY a.service_start_date`,
        [booking_id]
    );
    if (res.rows.length) return res.rows;
    // Finished or paused: nobody is current, so offer whoever was on it last.
    const last = await client.query(
        `SELECT a.assignment_id, a.staff_profile_id, a.daily_rate, a.status, sp.full_name, sp.staff_code
         FROM booking_staff_assignments a
         JOIN staff_profiles sp ON sp.staff_profile_id = a.staff_profile_id
         WHERE a.booking_id = $1
         ORDER BY a.service_start_date DESC, a.assigned_on DESC LIMIT 1`,
        [booking_id]
    );
    return last.rows;
};

// A booking needs shift setup once anything has been recorded against it without a shift.
const needsShiftSetup = async (client, booking_id) => {
    const res = await client.query(
        `SELECT EXISTS (SELECT 1 FROM booking_staff_assignments WHERE booking_id = $1)
             OR EXISTS (SELECT 1 FROM booking_daily_invoices WHERE booking_id = $1) AS needed`,
        [booking_id]
    );
    return res.rows[0].needed;
};

/**
 * setup: { shift_rate, slots: [{ start_time, duration_hours, label?, repeat_days?,
 *          staff_profile_id, daily_rate }] }
 * A slot naming a current staff member keeps their assignment. A current staff
 * member named in no slot is ended today; their history stays on the first shift.
 */
const convertToShiftBased = async (client, { booking_id, setup, userId }) => {
    const bookingRes = await client.query(`SELECT * FROM bookings WHERE booking_id = $1 FOR UPDATE`, [booking_id]);
    const booking = bookingRes.rows[0];
    if (!booking) throw fail('Booking not found', 404);
    if (booking.status === 'CANCELLED') throw fail('A cancelled booking cannot be converted.');

    const shiftRate = Number(setup?.shift_rate);
    if (!(shiftRate > 0)) throw fail('Enter the client shift rate.');
    const slots = Array.isArray(setup?.slots) ? setup.slots : [];
    if (slots.length === 0) throw fail('Add at least one shift.');
    for (const s of slots) {
        if (!s.start_time || !(Number(s.duration_hours) > 0 && Number(s.duration_hours) <= 24)) {
            throw fail('Every shift needs a start time and an end time.');
        }
        if (!s.staff_profile_id) throw fail('Every shift needs a staff member.');
        if (!(Number(s.daily_rate) > 0)) throw fail('Every shift needs a staff pay rate.');
    }

    const pending = await client.query(
        `SELECT 1 FROM scheduled_actions WHERE booking_id = $1 AND status = 'SCHEDULED' LIMIT 1`,
        [booking_id]
    );
    if (pending.rows.length) throw fail('This booking has a scheduled change pending. Cancel it first, then convert.', 409);

    // Shift invoices are unique per (date, shift), so a day split between staff cannot be mapped.
    const split = await client.query(
        `SELECT service_date FROM booking_daily_invoices WHERE booking_id = $1
         GROUP BY service_date HAVING COUNT(*) > 1 LIMIT 1`,
        [booking_id]
    );
    if (split.rows.length) throw fail('This booking has a day billed in more than one part, so it cannot be converted automatically.', 409);

    const businessDate = await getBusinessDate(client);
    const startDate = toDateStr(booking.start_date) || businessDate;
    const isOpen = booking.status !== 'COMPLETED';

    const allRes = await client.query(
        `SELECT * FROM booking_staff_assignments WHERE booking_id = $1 ORDER BY service_start_date, assigned_on`,
        [booking_id]
    );
    const current = allRes.rows.filter((a) => ['ACTIVE', 'SCHEDULED'].includes(a.status));

    // A finished booking has no current staff; the last assignment is the one to keep.
    const keepable = isOpen ? current : allRes.rows.slice(-1);

    const { pattern } = await createShiftPattern(client, {
        booking_id,
        shift_count: slots.length,
        slots: slots.map((s, i) => ({
            shift_number: i + 1,
            start_time: s.start_time,
            duration_hours: Number(s.duration_hours),
            label: s.label || null,
            repeat_days: s.repeat_days,
        })),
        // A future start would queue the pattern; current history needs it active now.
        effective_from_date: isFutureDate(startDate, businessDate) ? businessDate : startDate,
        created_by: userId,
    });
    const slotIds = pattern.slots.slice().sort((a, b) => a.shift_number - b.shift_number).map((s) => s.shift_slot_id);

    const slotOfAssignment = new Map();
    for (let i = 0; i < slots.length; i++) {
        const s = slots[i];
        const kept = keepable.find((a) => a.staff_profile_id === s.staff_profile_id && !slotOfAssignment.has(a.assignment_id));
        if (kept) {
            slotOfAssignment.set(kept.assignment_id, slotIds[i]);
            await client.query(
                `UPDATE booking_staff_assignments
                 SET shift_slot_id = $2, daily_rate = $3, service_start_time = $4, assigned_hours = $5
                 WHERE assignment_id = $1`,
                [kept.assignment_id, slotIds[i], Number(s.daily_rate), s.start_time, Number(s.duration_hours)]
            );
            continue;
        }
        if (!isOpen) throw fail('A completed booking can only keep its existing staff member.');

        const staffRes = await client.query(
            `SELECT full_name, can_dual_book FROM staff_profiles WHERE staff_profile_id = $1`,
            [s.staff_profile_id]
        );
        const staff = staffRes.rows[0];
        if (!staff) throw fail('Staff member not found', 404);
        const from = isFutureDate(startDate, businessDate) ? startDate : businessDate;
        const conflicts = await client.query(
            `SELECT 1 FROM booking_staff_assignments
             WHERE staff_profile_id = $1 AND booking_id != $2 AND status IN ('ACTIVE', 'SCHEDULED')
               AND service_start_date <= $3::date AND (service_end_date IS NULL OR service_end_date >= $3::date)
             LIMIT 2`,
            [s.staff_profile_id, booking_id, from]
        );
        if (conflicts.rows.length >= conflictThreshold(staff.can_dual_book)) {
            throw fail(`${staff.full_name} is not available.`);
        }
        const status = isFutureDate(startDate, businessDate) ? 'SCHEDULED' : 'ACTIVE';
        const ins = await client.query(
            `INSERT INTO booking_staff_assignments
                (booking_id, staff_profile_id, shift_slot_id, assigned_on, assigned_by, daily_rate,
                 service_start_date, amount_allocated, status, service_start_time, assigned_hours)
             VALUES ($1, $2, $3, NOW(), $4, $5, $6, $5, $7, $8, $9)
             RETURNING assignment_id`,
            [booking_id, s.staff_profile_id, slotIds[i], userId, Number(s.daily_rate), from, status, s.start_time, Number(s.duration_hours)]
        );
        if (status === 'SCHEDULED') {
            await client.query(
                `INSERT INTO scheduled_actions (booking_id, action_type, effective_date, payload, created_by)
                 VALUES ($1, 'ASSIGNMENT_START', $2, $3, $4)`,
                [booking_id, from, JSON.stringify({ assignment_id: ins.rows[0].assignment_id, staff_profile_id: s.staff_profile_id, shift_slot_id: slotIds[i] }), userId]
            );
        }
        await client.query(`UPDATE staff_profiles SET current_status = 'ASSIGNED' WHERE staff_profile_id = $1`, [s.staff_profile_id]);
    }

    // Everyone else (replaced or earlier staff) keeps their history on the first shift.
    for (const a of allRes.rows) {
        if (slotOfAssignment.has(a.assignment_id)) continue;
        const ending = ['ACTIVE', 'SCHEDULED'].includes(a.status);
        await client.query(
            `UPDATE booking_staff_assignments
             SET shift_slot_id = $2,
                 status = CASE WHEN $3 THEN 'COMPLETED' ELSE status END,
                 service_end_date = CASE WHEN $3 THEN GREATEST(service_start_date, $4::date) ELSE service_end_date END
             WHERE assignment_id = $1`,
            [a.assignment_id, slotIds[0], ending, businessDate]
        );
        slotOfAssignment.set(a.assignment_id, slotIds[0]);
        if (ending) {
            await client.query(
                `UPDATE staff_profiles SET current_status = 'AVAILABLE'
                 WHERE staff_profile_id = $1 AND NOT EXISTS (
                     SELECT 1 FROM booking_staff_assignments o
                     WHERE o.staff_profile_id = $1 AND o.status IN ('ACTIVE', 'SCHEDULED'))`,
                [a.staff_profile_id]
            );
        }
    }

    // Past amounts are not touched — records are only linked to a shift.
    for (const [assignmentId, slotId] of slotOfAssignment) {
        await client.query(
            `UPDATE staff_daily_attendance SET shift_slot_id = $2 WHERE assignment_id = $1 AND shift_slot_id IS NULL`,
            [assignmentId, slotId]
        );
        await client.query(
            `UPDATE booking_daily_invoices SET shift_slot_id = $2, assignment_id = NULL
             WHERE assignment_id = $1 AND shift_slot_id IS NULL`,
            [assignmentId, slotId]
        );
    }
    await client.query(
        `UPDATE booking_daily_invoices SET shift_slot_id = $2 WHERE booking_id = $1 AND shift_slot_id IS NULL`,
        [booking_id, slotIds[0]]
    );

    await client.query(
        `UPDATE bookings
         SET service_model = 'SHIFT_BASED', shift_rate = $2, repeat_days = NULL,
             scheduled_end_time = NULL, invoicing_mode = 'MANUAL', invoicing_mode_before_swap = NULL
         WHERE booking_id = $1`,
        [booking_id, shiftRate]
    );

    await discardDayDrafts(client, booking_id);

    return { pattern_id: pattern.pattern_id, slot_ids: slotIds };
};

/**
 * The reverse: SHIFT_BASED to LIVE_IN. One staff member continues.
 * setup: { staff_profile_id, daily_rate (client), staff_daily_rate, start_time,
 *          repeat_days?, invoicing_mode }
 * A day with a single record becomes an ordinary whole-day record. A day with several
 * (more than one shift) stays linked to its shifts — the billing paths treat any record
 * for a date as already billed. No amounts change.
 */
const convertToLiveIn = async (client, { booking_id, setup }) => {
    const bookingRes = await client.query(`SELECT * FROM bookings WHERE booking_id = $1 FOR UPDATE`, [booking_id]);
    const booking = bookingRes.rows[0];
    if (!booking) throw fail('Booking not found', 404);
    if (booking.status === 'CANCELLED') throw fail('A cancelled booking cannot be converted.');

    const clientRate = Number(setup?.daily_rate);
    const staffRate = Number(setup?.staff_daily_rate);
    if (!(clientRate > 0)) throw fail('Enter the client daily rate.');
    if (!(staffRate > 0)) throw fail('Enter the staff daily pay.');
    if (!setup.staff_profile_id) throw fail('Choose the staff member who continues.');
    if (!setup.start_time) throw fail('Enter the staff in time.');
    const mode = setup.invoicing_mode === 'MANUAL' ? 'MANUAL' : 'AUTO';

    const pending = await client.query(
        `SELECT 1 FROM scheduled_actions WHERE booking_id = $1 AND status = 'SCHEDULED' LIMIT 1`,
        [booking_id]
    );
    if (pending.rows.length) throw fail('This booking has a scheduled change pending. Cancel it first, then convert.', 409);

    const openMakeup = await client.query(
        `SELECT 1 FROM shift_reschedules r
         WHERE r.booking_id = $1 AND r.status = 'ACTIVE'
           AND NOT EXISTS (SELECT 1 FROM booking_daily_invoices i WHERE i.reschedule_id = r.reschedule_id)
         LIMIT 1`,
        [booking_id]
    );
    if (openMakeup.rows.length) throw fail('This booking has a rescheduled shift that is not billed yet. Bill or cancel it first.', 409);

    const businessDate = await getBusinessDate(client);
    const allRes = await client.query(
        `SELECT * FROM booking_staff_assignments WHERE booking_id = $1 ORDER BY service_start_date, assigned_on`,
        [booking_id]
    );
    const current = allRes.rows.filter((a) => ['ACTIVE', 'SCHEDULED'].includes(a.status));
    const candidates = current.length ? current : allRes.rows;
    const kept = candidates.filter((a) => a.staff_profile_id === setup.staff_profile_id && !a.reschedule_id).pop();
    if (!kept) throw fail('The continuing staff member must be one already on this booking.');

    await client.query(
        `UPDATE booking_staff_assignments
         SET daily_rate = $2, service_start_time = $3, assigned_hours = 24
         WHERE assignment_id = $1`,
        [kept.assignment_id, staffRate, setup.start_time]
    );

    for (const a of current) {
        if (a.assignment_id === kept.assignment_id) continue;
        await client.query(
            `UPDATE booking_staff_assignments
             SET status = 'COMPLETED', service_end_date = GREATEST(service_start_date, $2::date)
             WHERE assignment_id = $1`,
            [a.assignment_id, businessDate]
        );
        await client.query(
            `UPDATE staff_profiles SET current_status = 'AVAILABLE'
             WHERE staff_profile_id = $1 AND NOT EXISTS (
                 SELECT 1 FROM booking_staff_assignments o
                 WHERE o.staff_profile_id = $1 AND o.status IN ('ACTIVE', 'SCHEDULED'))`,
            [a.staff_profile_id]
        );
    }

    await client.query(
        `UPDATE booking_daily_invoices i SET shift_slot_id = NULL
         WHERE i.booking_id = $1 AND i.shift_slot_id IS NOT NULL AND i.reschedule_id IS NULL
           AND (SELECT COUNT(*) FROM booking_daily_invoices o
                WHERE o.booking_id = i.booking_id AND o.service_date = i.service_date) = 1`,
        [booking_id]
    );
    await client.query(
        `UPDATE staff_daily_attendance t SET shift_slot_id = NULL
         WHERE t.booking_id = $1 AND t.shift_slot_id IS NOT NULL AND t.reschedule_id IS NULL
           AND (SELECT COUNT(*) FROM staff_daily_attendance o
                WHERE o.assignment_id = t.assignment_id AND o.service_date = t.service_date) = 1`,
        [booking_id]
    );
    // The assignments themselves are no longer per shift.
    await client.query(
        `UPDATE booking_staff_assignments SET shift_slot_id = NULL WHERE booking_id = $1 AND reschedule_id IS NULL`,
        [booking_id]
    );
    await client.query(
        `UPDATE booking_shift_patterns
         SET status = 'SUPERSEDED', effective_to_date = GREATEST(effective_from_date, $2::date)
         WHERE booking_id = $1 AND status IN ('ACTIVE', 'SCHEDULED')`,
        [booking_id, businessDate]
    );

    await client.query(
        `UPDATE bookings
         SET service_model = 'LIVE_IN', daily_rate = $2, shift_rate = NULL, repeat_days = $3,
             invoicing_mode = $4, invoicing_mode_before_swap = NULL, assigned_staff_id = $5
         WHERE booking_id = $1`,
        [booking_id, clientRate, normalizeRepeatDays(setup.repeat_days), mode, setup.staff_profile_id]
    );

    await discardDayDrafts(client, booking_id);

    return { assignment_id: kept.assignment_id };
};

module.exports = { getCurrentAssignments, needsShiftSetup, convertToShiftBased, convertToLiveIn };
