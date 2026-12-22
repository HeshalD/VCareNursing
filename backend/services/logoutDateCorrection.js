// Correct a LIVE_IN staff member's log-out date after a swap.
//
// At a swap the outgoing staff is often logged out on the day the new staff arrives. When
// the client in fact kept both for a few days, this moves the outgoing log-out later:
//
//   - the outgoing staff is paid for the added days (rate editable per day),
//   - the incoming staff's unpaid days in the range can be paid too,
//   - the client can be charged a second time for each day both were on duty. That charge
//     is its own booking_daily_invoices row (assignment_id = outgoing, is_additional),
//     next to the ordinary charge for the day.
//
// The same action moves the date back, as far as the day the other staff started: pay for
// the days that fall away is reversed and their additional charges are cancelled.

const {
    creditStaffSalary, reverseStaffSalary, createServiceInvoice, reverseServiceInvoice,
    cancelUnpaidServiceInvoice, checkAndFlagBookingOverdue, isDayReallyUnpaid, releaseCancelledDaySurplus,
} = require('./billingService');
const { drawWalletForBooking } = require('./walletService');
const { reconcileBookingDays, releaseDay, paidOnDay } = require('./dayAllocation');
const { conflictThreshold } = require('./staffAvailability');
const { isServiceDay } = require('./repeatDays');

const ISO = /^\d{4}-\d{2}-\d{2}$/;
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
const BLOCKED_BOOKING_STATUSES = ['PENDING', 'CANCELLED', 'SCHEDULED'];
const DEFAULT_OUT_TIME = '18:00';
const MAX_DAYS = 62;

const fail = (statusCode, message) => Object.assign(new Error(message), { statusCode });
const money = (n) => `Rs. ${Number(n || 0).toLocaleString('en-LK')}`;
const dmy = (iso) => (iso ? `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}` : '');
const round2 = (n) => Math.round(Number(n || 0) * 100) / 100;

// An amount typed by the admin, or the default when the field was left alone.
const amountOr = (value, fallback, label) => {
    if (value === undefined || value === null || value === '') return round2(fallback);
    const n = Number(value);
    if (!Number.isFinite(n) || n < 0 || n > 10000000) throw fail(400, `${label} must be a valid amount`);
    return round2(n);
};

/**
 * What the correction would do, without writing anything.
 * `choices` is { 'YYYY-MM-DD': { outgoing_pay, outgoing_amount, incoming_pay, incoming_amount,
 * charge, charge_amount } }; anything left out takes the default.
 */
async function previewLogoutCorrection(client, {
    booking_id, assignment_id, new_date, new_time, choices = {}, lock = false,
}) {
    if (!assignment_id) throw fail(400, 'assignment_id is required');
    if (new_date && !ISO.test(String(new_date))) throw fail(400, 'new_date must be a date in YYYY-MM-DD format');
    if (new_time && !HHMM.test(String(new_time))) throw fail(400, 'new_time must be HH:mm');

    const bookingRes = await client.query(
        `SELECT booking_id, booking_code, client_id, service_model, status, daily_rate, repeat_days
         FROM bookings WHERE booking_id = $1 ${lock ? 'FOR UPDATE' : ''}`,
        [booking_id]
    );
    const booking = bookingRes.rows[0];
    if (!booking) throw fail(404, 'Booking not found');

    const blocks = [];
    const notices = [];
    const result = {
        ok: false, has_changes: false, blocks, notices,
        booking: { booking_id, booking_code: booking.booking_code, status: booking.status, client_id: booking.client_id },
        outgoing: null, incoming: null, bounds: null, current_date: null, new_date: null, new_time: null,
        days: [], totals: { outgoing: 0, incoming: 0, client: 0 },
    };

    if (booking.service_model !== 'LIVE_IN') {
        blocks.push('Correcting a log-out date is only available for live-in bookings.');
        return result;
    }
    if (BLOCKED_BOOKING_STATUSES.includes(booking.status)) {
        blocks.push(`A log-out date can't be corrected while the booking is ${booking.status.toLowerCase()}.`);
        return result;
    }

    const cols = `bsa.assignment_id, bsa.staff_profile_id, bsa.status, bsa.daily_rate,
        bsa.service_start_date::text AS start_date, bsa.service_end_date::text AS end_date,
        bsa.shift_slot_id, bsa.reschedule_id, sp.full_name, sp.staff_code, sp.can_dual_book`;

    const outRes = await client.query(
        `SELECT ${cols}
         FROM booking_staff_assignments bsa
         JOIN staff_profiles sp ON sp.staff_profile_id = bsa.staff_profile_id
         WHERE bsa.assignment_id = $1 AND bsa.booking_id = $2 ${lock ? 'FOR UPDATE OF bsa' : ''}`,
        [assignment_id, booking_id]
    );
    const outgoing = outRes.rows[0];
    if (!outgoing) throw fail(404, 'That assignment is not on this booking');
    if (outgoing.shift_slot_id || outgoing.reschedule_id) {
        blocks.push('Shift and makeup assignments have no log-out date to correct.');
        return result;
    }
    if (outgoing.status !== 'COMPLETED' || !outgoing.end_date) {
        blocks.push(`${outgoing.full_name} has not been logged out yet.`);
        return result;
    }

    // The staff member who took over: on duty on the current log-out date and started
    // no earlier than this one.
    const inRes = await client.query(
        `SELECT ${cols}
         FROM booking_staff_assignments bsa
         JOIN staff_profiles sp ON sp.staff_profile_id = bsa.staff_profile_id
         WHERE bsa.booking_id = $1 AND bsa.assignment_id <> $2
           AND bsa.staff_profile_id <> $3
           AND bsa.shift_slot_id IS NULL AND bsa.reschedule_id IS NULL
           AND bsa.status IN ('ACTIVE', 'COMPLETED')
           AND bsa.service_start_date >= $4::date AND bsa.service_start_date <= $5::date
           AND COALESCE(bsa.service_end_date, '9999-12-31'::date) >= $5::date
         ORDER BY bsa.service_start_date DESC, bsa.assigned_on DESC
         ${lock ? 'FOR UPDATE OF bsa' : ''}`,
        [booking_id, outgoing.assignment_id, outgoing.staff_profile_id, outgoing.start_date, outgoing.end_date]
    );
    if (inRes.rows.length !== 1) {
        blocks.push(inRes.rows.length === 0
            ? `Nobody took over from ${outgoing.full_name} on ${dmy(outgoing.end_date)}, so there is no second staff member to keep them alongside.`
            : `More than one other staff member was on duty on ${dmy(outgoing.end_date)}, so this can't be corrected automatically.`);
        return result;
    }
    const incoming = inRes.rows[0];

    const current = outgoing.end_date;
    const floor = incoming.start_date;
    const newDate = new_date || current;
    const today = (await client.query(`SELECT (DATE(NOW() AT TIME ZONE 'Asia/Colombo'))::text AS d`)).rows[0].d;

    // Latest allowed: today, the other staff's last day, and the day before this staff
    // member's own next assignment on the booking.
    const nextRes = await client.query(
        `SELECT (MIN(service_start_date) - 1)::text AS d
         FROM booking_staff_assignments
         WHERE booking_id = $1 AND staff_profile_id = $2 AND assignment_id <> $3
           AND status IN ('ACTIVE', 'COMPLETED', 'SCHEDULED')
           AND shift_slot_id IS NULL AND service_start_date > $4::date`,
        [booking_id, outgoing.staff_profile_id, outgoing.assignment_id, outgoing.start_date]
    );
    const latest = [today, incoming.end_date, nextRes.rows[0]?.d].filter(Boolean).sort()[0];

    const person = (a) => ({
        assignment_id: a.assignment_id, staff_profile_id: a.staff_profile_id, name: a.full_name,
        staff_code: a.staff_code, daily_rate: Number(a.daily_rate || 0), start_date: a.start_date, end_date: a.end_date,
    });
    result.outgoing = person(outgoing);
    result.incoming = person(incoming);
    result.current_date = current;
    result.new_date = newDate;
    result.bounds = { earliest: floor, latest };

    const outTimeRes = await client.query(
        `SELECT to_char(out_time AT TIME ZONE 'Asia/Colombo', 'HH24:MI') AS t
         FROM staff_daily_attendance
         WHERE assignment_id = $1 AND service_date = $2::date AND shift_slot_id IS NULL AND reschedule_id IS NULL`,
        [outgoing.assignment_id, current]
    );
    const currentTime = outTimeRes.rows[0]?.t || null;
    const time = new_time || currentTime || DEFAULT_OUT_TIME;
    result.current_time = currentTime;
    result.new_time = time;

    if (newDate < floor) {
        blocks.push(`The log-out can't be before ${dmy(floor)}, the day ${incoming.full_name} started.`);
    }
    if (newDate > latest) {
        blocks.push(`The log-out can't be after ${dmy(latest)}.`);
    }
    if (blocks.length) return result;

    const lo = newDate < current ? newDate : current;
    const hi = newDate < current ? current : newDate;
    const daysRes = await client.query(
        `SELECT d::date::text AS d FROM generate_series($1::date, $2::date, interval '1 day') AS d`,
        [lo, hi]
    );
    if (daysRes.rows.length > MAX_DAYS) {
        blocks.push(`That is more than ${MAX_DAYS} days. Check the date.`);
        return result;
    }
    const serviceDays = daysRes.rows.map((r) => r.d).filter((d) => isServiceDay(booking.repeat_days, d));
    if (!isServiceDay(booking.repeat_days, newDate)) {
        blocks.push(`${dmy(newDate)} is not one of this booking's service days.`);
        return result;
    }

    // ── things that make the range unsafe to change automatically ────────────────
    const others = await client.query(
        `SELECT sp.full_name
         FROM booking_staff_assignments bsa
         JOIN staff_profiles sp ON sp.staff_profile_id = bsa.staff_profile_id
         WHERE bsa.booking_id = $1 AND bsa.assignment_id NOT IN ($2, $3)
           AND bsa.status IN ('ACTIVE', 'COMPLETED', 'SCHEDULED')
           AND bsa.service_start_date <= $5::date
           AND COALESCE(bsa.service_end_date, '9999-12-31'::date) >= $4::date
         LIMIT 3`,
        [booking_id, outgoing.assignment_id, incoming.assignment_id, lo, hi]
    );
    for (const o of others.rows) {
        blocks.push(`${o.full_name} also has an assignment on this booking between ${dmy(lo)} and ${dmy(hi)}.`);
    }

    const exceptions = await client.query(
        `SELECT service_date::text AS d, attendance_status
         FROM staff_daily_attendance
         WHERE assignment_id IN ($1, $2) AND service_date BETWEEN $3::date AND $4::date
           AND attendance_status <> 'PRESENT'
         ORDER BY service_date LIMIT 3`,
        [outgoing.assignment_id, incoming.assignment_id, lo, hi]
    );
    for (const e of exceptions.rows) {
        blocks.push(`${dmy(e.d)} is marked ${e.attendance_status.replace('_', ' ').toLowerCase()}. Undo that first.`);
    }

    const pauses = await client.query(
        `SELECT paused_date::text AS d FROM booking_pauses
         WHERE booking_id = $1 AND paused_date <= $3::date
           AND COALESCE(resumed_date, resume_date, '9999-12-31'::date) > $2::date
         LIMIT 1`,
        [booking_id, lo, hi]
    );
    if (pauses.rows.length) blocks.push(`The booking was paused on ${dmy(pauses.rows[0].d)}, inside these days.`);

    const pendingActions = await client.query(
        `SELECT action_type, effective_date::text AS d FROM scheduled_actions
         WHERE booking_id = $1 AND status = 'SCHEDULED' LIMIT 1`,
        [booking_id]
    );
    if (pendingActions.rows.length) {
        const a = pendingActions.rows[0];
        blocks.push(`A scheduled change (${a.action_type.replace(/_/g, ' ').toLowerCase()} on ${dmy(a.d)}) is waiting on this booking. Run or cancel it first.`);
    }

    // ── per-day plan ─────────────────────────────────────────────────────────────
    const attRes = await client.query(
        `SELECT attendance_id, assignment_id, service_date::text AS d, salary_status, salary_amount
         FROM staff_daily_attendance
         WHERE assignment_id IN ($1, $2) AND shift_slot_id IS NULL AND reschedule_id IS NULL
           AND service_date BETWEEN $3::date AND $4::date`,
        [outgoing.assignment_id, incoming.assignment_id, lo, hi]
    );
    const rowFor = (assignmentId, d) => attRes.rows.find((r) => r.assignment_id === assignmentId && r.d === d) || null;

    const invRes = await client.query(
        `SELECT daily_invoice_id, service_date::text AS d, status, amount, assignment_id, is_additional
         FROM booking_daily_invoices
         WHERE booking_id = $1 AND shift_slot_id IS NULL AND reschedule_id IS NULL
           AND service_date BETWEEN $2::date AND $3::date`,
        [booking_id, lo, hi]
    );

    const side = (a, d, choice, role, covered) => {
        const row = rowFor(a.assignment_id, d);
        const status = row?.salary_status || null;
        const paid = Number(row?.salary_amount || 0);
        const beyond = role === 'OUTGOING' && d > newDate;
        const view = {
            role, assignment_id: a.assignment_id, staff_profile_id: a.staff_profile_id, name: a.full_name,
            attendance_id: row?.attendance_id || null, current_status: status,
            pay: false, amount: Number(a.daily_rate || 0), editable: false, action: 'NOTHING', delta: 0,
        };
        if (!covered && !row) return view;

        if (beyond) { // the day is no longer theirs
            if (status === 'PAID') { view.action = 'REVERSE'; view.amount = paid; view.delta = -paid; }
            else if (status === 'PENDING' || status === 'SKIPPED') view.action = 'REMOVE';
            else if (row) view.action = 'KEEP_UNPAID';
            return view;
        }
        if (status === 'PAID') { // already paid: amounts are changed with "Correct", not here
            view.action = 'KEEP_PAID'; view.pay = true; view.amount = paid;
            return view;
        }
        // The outgoing staff is paid for an added day unless unticked; the incoming
        // staff only when ticked.
        const wanted = role === 'OUTGOING'
            ? (choice.outgoing_pay === undefined ? d > current : choice.outgoing_pay === true)
            : choice.incoming_pay === true;
        view.editable = true;
        view.amount = amountOr(
            role === 'OUTGOING' ? choice.outgoing_amount : choice.incoming_amount,
            a.daily_rate, `Pay for ${dmy(d)}`
        );
        view.pay = wanted;
        if (wanted) {
            view.action = row ? 'PAY' : 'CREATE_PAY';
            view.delta = view.amount;
            if (!(view.amount > 0)) blocks.push(`Type a pay amount for ${a.full_name} on ${dmy(d)}.`);
        } else if (role === 'OUTGOING' && d > current) {
            view.action = status === 'PENDING' ? 'SKIP' : !row ? 'CREATE_SKIP' : 'KEEP_UNPAID';
        } else {
            view.action = row ? 'KEEP_UNPAID' : 'NOTHING';
        }
        return view;
    };

    const chargeFor = (d, choice) => {
        const rows = invRes.rows.filter((r) => r.d === d);
        const base = rows.filter((r) => !r.is_additional && r.status === 'INVOICED');
        const own = rows.find((r) => r.assignment_id === outgoing.assignment_id) || null;
        const baseAmount = round2(base.reduce((s, r) => s + Number(r.amount || 0), 0));
        const view = {
            base_amount: base.length ? baseAmount : null,
            existing_id: own?.daily_invoice_id || null,
            charge: false, amount: baseAmount || Number(booking.daily_rate || 0),
            editable: false, action: 'NONE', delta: 0, unavailable: null,
        };
        if (own && !own.is_additional) {
            if (own.status === 'INVOICED') view.unavailable = `${outgoing.full_name} already has their own charge on this day`;
            else view.unavailable = `${outgoing.full_name} already has a ${own.status.toLowerCase()} invoice record on this day`;
            return view;
        }
        const added = own?.status === 'INVOICED' ? own : null;
        const inRange = d <= newDate;

        if (added) {
            view.amount = Number(added.amount || 0);
            const keep = inRange && (choice.charge === undefined ? !(newDate === floor && current > floor) : choice.charge === true);
            view.charge = keep;
            view.editable = inRange;
            view.action = keep ? 'KEEP' : 'CANCEL';
            view.delta = keep ? 0 : -view.amount;
            return view;
        }
        if (!inRange) return view;
        if (!base.length) {
            view.unavailable = 'The client has no invoice for this day yet';
            return view;
        }
        // Default on for added days, and for the log-out day itself the first time round.
        const wanted = choice.charge === undefined
            ? d > current || (d === current && current === floor)
            : choice.charge === true;
        view.editable = true;
        view.amount = amountOr(choice.charge_amount, view.amount, `Client charge for ${dmy(d)}`);
        view.charge = wanted;
        if (wanted) {
            view.action = 'ADD';
            view.delta = view.amount;
            if (!(view.amount > 0)) blocks.push(`Type a client charge for ${dmy(d)}.`);
        }
        return view;
    };

    // A day the client's invoice was revoked can't be re-billed or re-staffed from here.
    const revoked = invRes.rows.filter((r) => !r.is_additional && r.status === 'REVOKED').map((r) => r.d).sort();
    if (revoked.length) {
        blocks.push(`The client invoice for ${revoked.slice(0, 3).map(dmy).join(', ')} was cancelled (revoked). That has to be sorted out by hand.`);
    }

    for (const d of serviceDays) {
        const choice = choices?.[d] || {};
        const incomingCovers = d >= incoming.start_date && (!incoming.end_date || d <= incoming.end_date);
        result.days.push({
            service_date: d,
            is_current: d === current,
            is_new: d === newDate,
            outgoing: side(outgoing, d, choice, 'OUTGOING', true),
            incoming: side(incoming, d, choice, 'INCOMING', incomingCovers),
            charge: chargeFor(d, choice),
        });
    }

    const sum = (pick) => round2(result.days.reduce((s, day) => s + pick(day), 0));
    result.totals = {
        outgoing: sum((day) => day.outgoing.delta),
        incoming: sum((day) => day.incoming.delta),
        client: sum((day) => day.charge.delta),
    };
    result.has_changes = newDate !== current
        || (Boolean(new_time) && new_time !== currentTime)
        || result.days.some((day) => day.outgoing.delta || day.incoming.delta || ['ADD', 'CANCEL'].includes(day.charge.action));

    // ── non-blocking warnings ───────────────────────────────────────────────────
    for (const [key, a] of [['outgoing', outgoing], ['incoming', incoming]]) {
        const reversed = result.days.filter((day) => day[key].action === 'REVERSE');
        if (reversed.length) {
            const amount = reversed.reduce((s, day) => s - day[key].delta, 0);
            const first = reversed[0].service_date;
            const payout = await client.query(
                `SELECT paid_at::date::text AS d FROM staff_payments_tracking
                 WHERE staff_profile_id = $1 AND status IS DISTINCT FROM 'VOIDED'
                   AND (paid_at AT TIME ZONE 'Asia/Colombo')::date >= $2::date
                 ORDER BY paid_at DESC LIMIT 1`,
                [a.staff_profile_id, first]
            );
            notices.push(payout.rows.length
                ? `${a.full_name} has already had a payout (${dmy(payout.rows[0].d)}) covering ${dmy(first)}. ${money(amount)} will come off their next payout.`
                : `${money(amount)} already paid to ${a.full_name} will be reversed.`);
        }

        const gained = result.days.filter((day) => ['PAY', 'CREATE_PAY'].includes(day[key].action)).map((day) => day.service_date);
        if (!gained.length) continue;
        const first = gained[0];
        const last = gained[gained.length - 1];
        const conflicts = await client.query(
            `SELECT b.booking_code FROM booking_staff_assignments o
             JOIN bookings b ON b.booking_id = o.booking_id
             WHERE o.staff_profile_id = $1 AND o.booking_id <> $2
               AND o.status IN ('ACTIVE', 'COMPLETED', 'SCHEDULED')
               AND o.service_start_date <= $4::date
               AND COALESCE(o.service_end_date, '9999-12-31'::date) >= $3::date
             LIMIT 2`,
            [a.staff_profile_id, booking_id, first, last]
        );
        if (conflicts.rows.length >= conflictThreshold(a.can_dual_book)) {
            notices.push(`${a.full_name} was also on ${conflicts.rows.map((c) => c.booking_code).join(', ')} during ${dmy(first)} to ${dmy(last)}. Check they really worked here.`);
        }
        const leave = await client.query(
            `SELECT start_date::text AS s, end_date::text AS e FROM staff_leave_requests
             WHERE staff_profile_id = $1 AND status = 'APPROVED'
               AND start_date <= $3::date AND end_date >= $2::date
             LIMIT 1`,
            [a.staff_profile_id, first, last]
        );
        if (leave.rows.length) {
            notices.push(`${a.full_name} has approved leave ${dmy(leave.rows[0].s)} to ${dmy(leave.rows[0].e)}, overlapping these days. The leave is not changed.`);
        }
    }
    if (result.totals.client > 0) {
        notices.push(`${money(result.totals.client)} is added to what the client owes on this booking.`);
    }
    if (result.totals.client < 0) {
        notices.push(`${money(-result.totals.client)} of charges are cancelled. Anything the client already paid on them goes back to their wallet.`);
    }

    result.ok = blocks.length === 0;
    return result;
}

/**
 * Applies the correction inside the caller's open transaction. Re-runs the preview under
 * lock, so anything that changed since the admin looked is caught.
 */
async function applyLogoutCorrection(client, {
    booking_id, assignment_id, new_date, new_time, choices, expected_current_date, expected_totals,
    reason, deciderUserId, deciderName,
}) {
    const preview = await previewLogoutCorrection(client, {
        booking_id, assignment_id, new_date, new_time, choices, lock: true,
    });
    if (preview.current_date && expected_current_date && preview.current_date !== expected_current_date) {
        throw fail(409, `The log-out is now on ${dmy(preview.current_date)}, not ${dmy(expected_current_date)}. Reload and try again.`);
    }
    if (!preview.ok) throw fail(409, preview.blocks[0]);
    if (!preview.has_changes) throw fail(400, 'There is nothing to change.');
    // The money must be what the admin saw on screen.
    if (expected_totals && ['outgoing', 'incoming', 'client'].some((k) => round2(expected_totals[k]) !== preview.totals[k])) {
        throw fail(409, 'These days have changed since you looked. Check the preview again.');
    }

    const { outgoing, incoming, current_date: current, new_date: newDate, new_time: time } = preview;
    const clientId = preview.booking.client_id;
    const why = `Log-out corrected ${dmy(current)} → ${dmy(newDate)}${reason ? ` — ${reason}` : ''}`;

    await client.query(
        `UPDATE booking_staff_assignments SET service_end_date = $2::date, updated_at = NOW() WHERE assignment_id = $1`,
        [outgoing.assignment_id, newDate]
    );

    const ensureRow = async (side, d) => {
        if (side.attendance_id) return side.attendance_id;
        const ins = await client.query(
            `INSERT INTO staff_daily_attendance (booking_id, assignment_id, staff_profile_id, service_date, entry_mode, attendance_status)
             VALUES ($1, $2, $3, $4::date, 'MANUAL', 'PRESENT')
             ON CONFLICT (assignment_id, service_date) WHERE shift_slot_id IS NULL DO NOTHING
             RETURNING attendance_id`,
            [booking_id, side.assignment_id, side.staff_profile_id, d]
        );
        if (ins.rows[0]) return ins.rows[0].attendance_id;
        const again = await client.query(
            `SELECT attendance_id FROM staff_daily_attendance WHERE assignment_id = $1 AND service_date = $2::date AND shift_slot_id IS NULL`,
            [side.assignment_id, d]
        );
        return again.rows[0].attendance_id;
    };
    const addNote = (attendanceId) => client.query(
        `UPDATE staff_daily_attendance SET notes = CONCAT_WS(' | ', NULLIF(notes, ''), $2::text), updated_at = NOW() WHERE attendance_id = $1`,
        [attendanceId, why]
    );

    // ── staff pay ────────────────────────────────────────────────────────────────
    for (const day of preview.days) {
        const d = day.service_date;
        for (const side of [day.outgoing, day.incoming]) {
            switch (side.action) {
                case 'PAY':
                case 'CREATE_PAY': {
                    const attendanceId = await ensureRow(side, d);
                    const txId = await creditStaffSalary(client, {
                        staff_profile_id: side.staff_profile_id, booking_id, amount: side.amount,
                        notes: `Daily earnings for ${d} — ${why}`, work_date: d,
                    });
                    await client.query(
                        `UPDATE staff_daily_attendance
                         SET salary_status = 'PAID', salary_amount = $2, salary_transaction_id = $3,
                             revoked_at = NULL, revoked_by_user_id = NULL, revoked_by_name = NULL,
                             revoke_reason = NULL, reversal_transaction_id = NULL,
                             decided_by_user_id = $4, decided_by_name = $5, decided_at = NOW(), updated_at = NOW()
                         WHERE attendance_id = $1`,
                        [attendanceId, side.amount, txId, deciderUserId || null, deciderName]
                    );
                    await addNote(attendanceId);
                    break;
                }
                case 'REVERSE': {
                    const amount = Number(side.amount || 0);
                    const txId = amount > 0
                        ? await reverseStaffSalary(client, {
                            staff_profile_id: side.staff_profile_id, booking_id, amount,
                            notes: `Reversal of ${d} salary — ${why}`, work_date: d,
                        })
                        : null;
                    await client.query(
                        `UPDATE staff_daily_attendance
                         SET salary_status = 'REVOKED', reversal_transaction_id = $2, revoked_at = NOW(),
                             revoked_by_user_id = $3, revoked_by_name = $4, revoke_reason = $5, updated_at = NOW()
                         WHERE attendance_id = $1`,
                        [side.attendance_id, txId, deciderUserId || null, deciderName, why]
                    );
                    break;
                }
                case 'SKIP':
                case 'CREATE_SKIP': {
                    const attendanceId = await ensureRow(side, d);
                    await client.query(
                        `UPDATE staff_daily_attendance
                         SET salary_status = 'SKIPPED', salary_amount = NULL, salary_transaction_id = NULL,
                             decided_by_user_id = $2, decided_by_name = $3, decided_at = NOW(), updated_at = NOW()
                         WHERE attendance_id = $1`,
                        [attendanceId, deciderUserId || null, deciderName]
                    );
                    await addNote(attendanceId);
                    break;
                }
                case 'REMOVE': {
                    // No money on this row. Keep it (as skipped) only if a correction record points at it.
                    const refs = await client.query(
                        `SELECT 1 FROM booking_amount_corrections WHERE attendance_id = $1 LIMIT 1`, [side.attendance_id]
                    );
                    if (refs.rows.length) {
                        await client.query(
                            `UPDATE staff_daily_attendance SET salary_status = 'SKIPPED', salary_amount = NULL, updated_at = NOW() WHERE attendance_id = $1`,
                            [side.attendance_id]
                        );
                        await addNote(side.attendance_id);
                    } else {
                        await client.query(`DELETE FROM staff_daily_attendance WHERE attendance_id = $1`, [side.attendance_id]);
                    }
                    break;
                }
                default:
                    break;
            }
        }
    }

    // ── out time: it now belongs to the new log-out day only ─────────────────────
    const lo = newDate < current ? newDate : current;
    const hi = newDate < current ? current : newDate;
    if (newDate !== current) {
        await client.query(
            `UPDATE staff_daily_attendance
             SET out_time = NULL, hours_served = NULL, updated_at = NOW()
             WHERE assignment_id = $1 AND service_date BETWEEN $2::date AND $3::date AND service_date <> $4::date
               AND shift_slot_id IS NULL AND out_time IS NOT NULL`,
            [outgoing.assignment_id, lo, hi, newDate]
        );
    }
    if (newDate !== current || (new_time && new_time !== preview.current_time)) {
        await client.query(
            `UPDATE staff_daily_attendance
             SET out_time = $3::timestamptz,
                 hours_served = CASE WHEN in_time IS NOT NULL AND $3::timestamptz > in_time
                     THEN ROUND((EXTRACT(EPOCH FROM ($3::timestamptz - in_time)) / 3600)::numeric, 2) END,
                 updated_at = NOW()
             WHERE assignment_id = $1 AND service_date = $2::date AND shift_slot_id IS NULL`,
            [outgoing.assignment_id, newDate, `${newDate}T${time}:00+05:30`]
        );
    }

    // ── client charges ───────────────────────────────────────────────────────────
    const cancels = preview.days.filter((day) => day.charge.action === 'CANCEL');
    const adds = preview.days.filter((day) => day.charge.action === 'ADD');

    // Which days were actually paid is decided before anything is reversed.
    const paidBefore = new Map();
    let cancelledUnpaidTotal = 0;
    if (cancels.length) {
        await reconcileBookingDays(client, booking_id);
        for (const day of cancels) paidBefore.set(day.charge.existing_id, await paidOnDay(client, day.charge.existing_id));
    }
    for (const day of cancels) {
        const d = day.service_date;
        const { existing_id: id, amount } = day.charge;
        const unpaid = await isDayReallyUnpaid(client, {
            booking_id, amount, allocatedUnpaid: amount > 0.005 && (paidBefore.get(id) || 0) <= 0.005,
        });
        if (unpaid) cancelledUnpaidTotal += amount;
        const reversalId = unpaid
            ? await cancelUnpaidServiceInvoice(client, {
                booking_id, client_id: clientId, amount, serviceDate: d, reason: why,
            })
            : await reverseServiceInvoice(client, {
                booking_id, client_id: clientId, amount,
                notes: `Reversal of ${d} invoice — ${why}`, settlementAction: 'WALLET_REFUND',
            });
        await client.query(
            `UPDATE booking_daily_invoices
             SET status = 'REVOKED', reversal_transaction_id = $2, revoked_at = NOW(), revoked_by_user_id = $3,
                 revoked_by_name = $4, revoke_reason = $5, settlement_action = $6, updated_at = NOW()
             WHERE daily_invoice_id = $1`,
            [id, reversalId, deciderUserId || null, deciderName, why, unpaid ? 'NO_CHARGE' : 'WALLET_REFUND']
        );
        await releaseDay(client, id, 'Day revoked');
    }
    await releaseCancelledDaySurplus(client, booking_id, cancelledUnpaidTotal);

    for (const day of adds) {
        const d = day.service_date;
        const { amount } = day.charge;
        const note = `Additional staff on duty: ${outgoing.name} (${outgoing.staff_code}), alongside ${incoming.name}`;
        const txId = await createServiceInvoice(client, {
            booking_id, client_id: clientId, amount, notes: `${note} — charge for ${d}`,
        });
        await drawWalletForBooking(client, {
            booking_id, client_id: clientId, maxAmount: amount, verified_by: deciderUserId || null,
        });
        await client.query(
            `INSERT INTO booking_daily_invoices (
                booking_id, service_date, entry_mode, status, amount, transaction_id,
                decided_by_user_id, decided_by_name, decided_at, assignment_id, is_additional, notes
             ) VALUES ($1, $2::date, 'MANUAL', 'INVOICED', $3, $4, $5, $6, NOW(), $7, TRUE, $8)
             ON CONFLICT (booking_id, service_date, assignment_id) WHERE assignment_id IS NOT NULL
             DO UPDATE SET status = 'INVOICED', amount = EXCLUDED.amount, transaction_id = EXCLUDED.transaction_id,
                 decided_by_user_id = EXCLUDED.decided_by_user_id, decided_by_name = EXCLUDED.decided_by_name,
                 decided_at = NOW(), is_additional = TRUE, notes = EXCLUDED.notes, entry_mode = 'MANUAL',
                 revoked_at = NULL, revoked_by_user_id = NULL, revoked_by_name = NULL, revoke_reason = NULL,
                 reversal_transaction_id = NULL, settlement_action = NULL, pdf_url = NULL,
                 whatsapp_sent_at = NULL, updated_at = NOW()`,
            [booking_id, d, amount, txId, deciderUserId || null, deciderName, outgoing.assignment_id, note]
        );
    }

    if (cancels.length || adds.length) {
        await reconcileBookingDays(client, booking_id);
        await checkAndFlagBookingOverdue(client, booking_id);
    }

    return preview;
}

module.exports = { previewLogoutCorrection, applyLogoutCorrection };
