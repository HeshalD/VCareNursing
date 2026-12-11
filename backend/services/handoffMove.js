// Move a LIVE_IN staff handoff (a swap) to a different day.
//
// A handoff is two back-to-back assignments on one booking: the outgoing staff's
// assignment ends on day H and the incoming staff's starts on day H. Moving it to day N
// re-dates both assignments and re-settles staff pay for every day between H and N:
//
//   day < N  → the outgoing staff's full day (paid at their rate)
//   day = N  → the new handoff day: outgoing gets the out time, incoming the in time.
//              Pay defaults to outgoing paid / incoming not paid; the admin can flip each.
//   day > N  → the incoming staff's full day (paid at their rate)
//
// A day that changes hands has the losing staff's pay reversed (REVOKED, money comes back
// off their earnings, so it is taken from their next payout if already paid out) and the
// gaining staff paid. Client invoices are never touched: the client is billed per day at
// the booking rate, whoever worked it.
//
// Rules (checked in the preview and again, under lock, in the apply transaction):
//   - LIVE_IN only; the two assignments must be back to back (no gap or overlap).
//   - The new day must fall after the outgoing staff's start, before the incoming staff's
//     end (if they have left), and no later than today.
//   - Nothing else may sit inside the moved days: another staff member or makeup, a pause,
//     a leave/absent day, a cancelled (revoked) client day, or a pending scheduled action.

const { creditStaffSalary, reverseStaffSalary } = require('./billingService');
const { conflictThreshold } = require('./staffAvailability');

const ISO = /^\d{4}-\d{2}-\d{2}$/;
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
const BLOCKED_BOOKING_STATUSES = ['PENDING', 'CANCELLED', 'SCHEDULED'];

const fail = (statusCode, message) => Object.assign(new Error(message), { statusCode });
const money = (n) => `Rs. ${Number(n || 0).toLocaleString('en-LK')}`;
const dmy = (iso) => (iso ? `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}` : '');

/**
 * What the move would do, without writing anything.
 * Returns { ok, blocks, notices, booking, handoff, bounds, days, staff_totals }.
 * `days` is one entry per day in the moved range, with an action for each staff member.
 */
async function previewHandoffMove(client, {
    booking_id, incoming_assignment_id, new_date, new_time, handoff_pay, lock = false,
}) {
    if (!incoming_assignment_id) throw fail(400, 'incoming_assignment_id is required');
    if (!ISO.test(String(new_date || ''))) throw fail(400, 'new_date must be a date in YYYY-MM-DD format');
    if (new_time !== undefined && new_time !== null && new_time !== '' && !HHMM.test(String(new_time))) {
        throw fail(400, 'new_time must be HH:mm');
    }
    const pay = {
        outgoing: handoff_pay?.outgoing === undefined ? true : handoff_pay.outgoing === true,
        incoming: handoff_pay?.incoming === undefined ? false : handoff_pay.incoming === true,
    };

    const forUpdate = lock ? 'FOR UPDATE' : '';
    const bookingRes = await client.query(
        `SELECT booking_id, booking_code, service_model, status FROM bookings WHERE booking_id = $1 ${forUpdate}`,
        [booking_id]
    );
    const booking = bookingRes.rows[0];
    if (!booking) throw fail(404, 'Booking not found');

    const blocks = [];
    const notices = [];
    const result = {
        ok: false, blocks, notices,
        booking: { booking_id, booking_code: booking.booking_code, status: booking.status },
        handoff: null, bounds: null, days: [], staff_totals: [], handoff_pay: pay,
    };

    if (booking.service_model !== 'LIVE_IN') {
        blocks.push('Moving a swap date is only available for live-in bookings.');
        return result;
    }
    if (BLOCKED_BOOKING_STATUSES.includes(booking.status)) {
        blocks.push(`Swaps can't be moved while the booking is ${booking.status.toLowerCase()}.`);
        return result;
    }

    const assignmentCols = `bsa.assignment_id, bsa.staff_profile_id, bsa.status, bsa.daily_rate,
        bsa.service_start_date::text AS start_date, bsa.service_end_date::text AS end_date,
        bsa.shift_slot_id, bsa.reschedule_id, sp.full_name, sp.staff_code, sp.can_dual_book`;

    const inRes = await client.query(
        `SELECT ${assignmentCols}
         FROM booking_staff_assignments bsa
         JOIN staff_profiles sp ON sp.staff_profile_id = bsa.staff_profile_id
         WHERE bsa.assignment_id = $1 AND bsa.booking_id = $2 ${lock ? 'FOR UPDATE OF bsa' : ''}`,
        [incoming_assignment_id, booking_id]
    );
    const incoming = inRes.rows[0];
    if (!incoming) throw fail(404, 'That assignment is not on this booking');
    if (incoming.shift_slot_id || incoming.reschedule_id) {
        blocks.push('Shift and makeup assignments have no swap date to move.');
        return result;
    }
    if (!['ACTIVE', 'COMPLETED'].includes(incoming.status)) {
        blocks.push(`${incoming.full_name} has not started yet, so there is no swap to move.`);
        return result;
    }

    const outRes = await client.query(
        `SELECT ${assignmentCols}
         FROM booking_staff_assignments bsa
         JOIN staff_profiles sp ON sp.staff_profile_id = bsa.staff_profile_id
         WHERE bsa.booking_id = $1 AND bsa.assignment_id <> $2
           AND bsa.shift_slot_id IS NULL AND bsa.reschedule_id IS NULL
           AND bsa.status = 'COMPLETED' AND bsa.service_end_date = $3::date
         ORDER BY bsa.assigned_on DESC
         ${lock ? 'FOR UPDATE OF bsa' : ''}`,
        [booking_id, incoming.assignment_id, incoming.start_date]
    );
    if (outRes.rows.length !== 1) {
        blocks.push(outRes.rows.length === 0
            ? `Nobody hands over to ${incoming.full_name} on ${dmy(incoming.start_date)}, so there is no back-to-back swap to move here.`
            : `More than one staff member left on ${dmy(incoming.start_date)}, so this swap can't be moved automatically.`);
        return result;
    }
    const outgoing = outRes.rows[0];
    if (outgoing.staff_profile_id === incoming.staff_profile_id) {
        blocks.push('Both sides of this swap are the same staff member.');
        return result;
    }

    const oldDate = incoming.start_date;
    const today = (await client.query(`SELECT (DATE(NOW() AT TIME ZONE 'Asia/Colombo'))::text AS d`)).rows[0].d;
    const shift = async (iso, n) => (await client.query(`SELECT ($1::date + $2::int)::text AS d`, [iso, n])).rows[0].d;
    const earliest = await shift(outgoing.start_date, 1);
    const latestCandidates = [today];
    if (incoming.end_date) latestCandidates.push(await shift(incoming.end_date, -1));
    const latest = latestCandidates.sort()[0];

    // The existing handoff time (from the incoming staff's in time) is the default for the new day.
    const oldInRes = await client.query(
        `SELECT to_char(in_time AT TIME ZONE 'Asia/Colombo', 'HH24:MI') AS t
         FROM staff_daily_attendance
         WHERE assignment_id = $1 AND service_date = $2::date AND shift_slot_id IS NULL AND in_time IS NOT NULL`,
        [incoming.assignment_id, oldDate]
    );
    const oldTime = oldInRes.rows[0]?.t || null;
    const time = new_time || oldTime || '08:00';

    const person = (a) => ({
        assignment_id: a.assignment_id, staff_profile_id: a.staff_profile_id, name: a.full_name,
        staff_code: a.staff_code, daily_rate: Number(a.daily_rate || 0), start_date: a.start_date, end_date: a.end_date,
    });
    result.handoff = {
        outgoing: person(outgoing), incoming: person(incoming),
        old_date: oldDate, old_time: oldTime, new_date, new_time: time,
    };
    result.bounds = { earliest, latest };

    if (new_date === oldDate) {
        blocks.push(`The swap is already on ${dmy(oldDate)}. To change only the time, use "Edit times" on the assignment.`);
        return result;
    }
    if (new_date < earliest) {
        blocks.push(`The swap can't move before ${dmy(earliest)}: ${outgoing.full_name} started on ${dmy(outgoing.start_date)}.`);
    }
    if (new_date > latest) {
        blocks.push(latest === today
            ? `The swap can't move past today (${dmy(today)}).`
            : `The swap can't move past ${dmy(latest)}: ${incoming.full_name} handed over to the next staff member on ${dmy(incoming.end_date)}.`);
    }
    if (blocks.length) return result;

    const lo = new_date < oldDate ? new_date : oldDate;
    const hi = new_date < oldDate ? oldDate : new_date;

    // ── things that make the range unsafe to re-settle automatically ─────────────
    const others = await client.query(
        `SELECT sp.full_name, bsa.reschedule_id IS NOT NULL AS is_makeup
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
        blocks.push(`${o.full_name} also has ${o.is_makeup ? 'a makeup shift' : 'an assignment'} on this booking between ${dmy(lo)} and ${dmy(hi)}.`);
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
    if (pauses.rows.length) blocks.push(`The booking was paused on ${dmy(pauses.rows[0].d)}, inside the days being moved.`);

    const revokedClientDays = await client.query(
        `SELECT service_date::text AS d FROM booking_daily_invoices
         WHERE booking_id = $1 AND status = 'REVOKED' AND shift_slot_id IS NULL AND NOT is_additional
           AND service_date BETWEEN $2::date AND $3::date
         ORDER BY service_date LIMIT 3`,
        [booking_id, lo, hi]
    );
    if (revokedClientDays.rows.length) {
        blocks.push(`The client day${revokedClientDays.rows.length > 1 ? 's' : ''} ${revokedClientDays.rows.map((r) => dmy(r.d)).join(', ')} ${revokedClientDays.rows.length > 1 ? 'were' : 'was'} cancelled (revoked). Moving staff pay across a cancelled day has to be done by hand.`);
    }

    const pendingActions = await client.query(
        `SELECT action_type, effective_date::text AS d FROM scheduled_actions
         WHERE booking_id = $1 AND status = 'SCHEDULED' LIMIT 1`,
        [booking_id]
    );
    if (pendingActions.rows.length) {
        const a = pendingActions.rows[0];
        blocks.push(`A scheduled change (${a.action_type.replace(/_/g, ' ').toLowerCase()} on ${dmy(a.d)}) is waiting on this booking. Run or cancel it first.`);
    }

    for (const a of [outgoing, incoming]) {
        if (!(Number(a.daily_rate) > 0)) blocks.push(`${a.full_name} has no daily pay rate on this booking. Set one on the Rates tab first.`);
    }

    // ── per-day plan ─────────────────────────────────────────────────────────────
    const daysRes = await client.query(
        `SELECT d::date::text AS d FROM generate_series($1::date, $2::date, interval '1 day') AS d`,
        [lo, hi]
    );
    const attRes = await client.query(
        `SELECT attendance_id, assignment_id, service_date::text AS d, salary_status, salary_amount,
                in_time, out_time, attendance_status
         FROM staff_daily_attendance
         WHERE assignment_id IN ($1, $2) AND shift_slot_id IS NULL AND reschedule_id IS NULL
           AND service_date BETWEEN $3::date AND $4::date`,
        [outgoing.assignment_id, incoming.assignment_id, lo, hi]
    );
    const rowFor = (assignmentId, d) => attRes.rows.find((r) => r.assignment_id === assignmentId && r.d === d) || null;

    // What happens to one staff member's row on one day.
    const planSide = (a, d, role, want) => {
        const row = rowFor(a.assignment_id, d);
        const status = row?.salary_status || null;
        const paid = Number(row?.salary_amount || 0);
        const rate = Number(a.daily_rate || 0);
        let action;
        let delta = 0;
        if (want === 'PAY') {
            if (status === 'PAID') action = 'KEEP_PAID';
            else { action = row ? 'PAY' : 'CREATE_PAY'; delta = rate; }
        } else if (want === 'NO_PAY') {
            if (status === 'PAID') { action = 'REVERSE'; delta = -paid; }
            else if (status === 'PENDING') action = 'SKIP';
            else if (!row) action = 'CREATE_SKIP';
            else action = 'KEEP_UNPAID';
        } else { // NONE: the day is no longer theirs
            if (status === 'PAID') { action = 'REVERSE'; delta = -paid; }
            else if (status === 'PENDING' || status === 'SKIPPED') action = 'REMOVE';
            else action = row ? 'KEEP_UNPAID' : 'NOTHING';
        }
        return {
            role, assignment_id: a.assignment_id, staff_profile_id: a.staff_profile_id, name: a.full_name,
            attendance_id: row?.attendance_id || null, current_status: status, current_amount: row ? paid : null,
            want, action, delta,
        };
    };

    for (const { d } of daysRes.rows) {
        const isHandoff = d === new_date;
        const outWant = d < new_date ? 'PAY' : isHandoff ? (pay.outgoing ? 'PAY' : 'NO_PAY') : 'NONE';
        const inWant = d > new_date ? 'PAY' : isHandoff ? (pay.incoming ? 'PAY' : 'NO_PAY') : 'NONE';
        result.days.push({
            service_date: d,
            owner: isHandoff ? 'HANDOFF' : d < new_date ? 'OUTGOING' : 'INCOMING',
            was_owner: d === oldDate ? 'HANDOFF' : d < oldDate ? 'OUTGOING' : 'INCOMING',
            outgoing: planSide(outgoing, d, 'OUTGOING', outWant),
            incoming: planSide(incoming, d, 'INCOMING', inWant),
        });
    }

    const totalFor = (key) => result.days.reduce((s, day) => s + day[key].delta, 0);
    result.staff_totals = [
        { role: 'OUTGOING', name: outgoing.full_name, staff_code: outgoing.staff_code, delta: totalFor('outgoing') },
        { role: 'INCOMING', name: incoming.full_name, staff_code: incoming.staff_code, delta: totalFor('incoming') },
    ];

    // ── non-blocking warnings ───────────────────────────────────────────────────
    for (const [key, a] of [['outgoing', outgoing], ['incoming', incoming]]) {
        const reversed = result.days.filter((day) => day[key].action === 'REVERSE');
        if (reversed.length) {
            const amount = reversed.reduce((s, day) => s - day[key].delta, 0);
            const firstDay = reversed[0].service_date;
            const payout = await client.query(
                `SELECT paid_at::date::text AS d FROM staff_payments_tracking
                 WHERE staff_profile_id = $1 AND status IS DISTINCT FROM 'VOIDED'
                   AND (paid_at AT TIME ZONE 'Asia/Colombo')::date >= $2::date
                 ORDER BY paid_at DESC LIMIT 1`,
                [a.staff_profile_id, firstDay]
            );
            notices.push(payout.rows.length
                ? `${a.full_name} has already had a payout (${dmy(payout.rows[0].d)}) covering ${dmy(firstDay)}. ${money(amount)} will come off their next payout.`
                : `${money(amount)} already paid to ${a.full_name} will be reversed.`);
        }

        const gained = result.days.filter((day) => day[key].want === 'PAY' && ['PAY', 'CREATE_PAY'].includes(day[key].action)).map((day) => day.service_date);
        if (gained.length) {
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
                notices.push(`${a.full_name} has approved leave ${dmy(leave.rows[0].s)} to ${dmy(leave.rows[0].e)}, overlapping the days they would gain. The leave is not changed.`);
            }
        }
    }
    notices.push('Client invoices are not changed: the client is billed per day, whoever worked it.');

    result.ok = blocks.length === 0;
    return result;
}

/**
 * Applies the move inside the caller's open transaction. Re-runs the preview under lock,
 * so anything that changed since the admin looked is caught.
 */
async function applyHandoffMove(client, {
    booking_id, incoming_assignment_id, new_date, new_time, handoff_pay, expected_old_date,
    reason, deciderUserId, deciderName,
}) {
    const preview = await previewHandoffMove(client, {
        booking_id, incoming_assignment_id, new_date, new_time, handoff_pay, lock: true,
    });
    if (preview.handoff && expected_old_date && preview.handoff.old_date !== expected_old_date) {
        throw fail(409, `This swap is now on ${dmy(preview.handoff.old_date)}, not ${dmy(expected_old_date)}. Reload and try again.`);
    }
    if (!preview.ok) throw fail(409, preview.blocks[0]);

    const { outgoing, incoming, old_date: oldDate, new_time: time } = preview.handoff;
    const why = `Swap moved ${dmy(oldDate)} → ${dmy(new_date)}${reason ? ` — ${reason}` : ''}`;
    // Handoff moment on the new day, in Sri Lanka time.
    const handoffAt = `${new_date}T${time}:00+05:30`;

    await client.query(
        `UPDATE booking_staff_assignments SET service_end_date = $2::date, updated_at = NOW() WHERE assignment_id = $1`,
        [outgoing.assignment_id, new_date]
    );
    await client.query(
        `UPDATE booking_staff_assignments SET service_start_date = $2::date, updated_at = NOW() WHERE assignment_id = $1`,
        [incoming.assignment_id, new_date]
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

    const applied = [];
    for (const day of preview.days) {
        const d = day.service_date;
        for (const side of [day.outgoing, day.incoming]) {
            const rate = side.role === 'OUTGOING' ? outgoing.daily_rate : incoming.daily_rate;
            let attendanceId = side.attendance_id;

            switch (side.action) {
                case 'PAY':
                case 'CREATE_PAY': {
                    attendanceId = await ensureRow(side, d);
                    const txId = await creditStaffSalary(client, {
                        staff_profile_id: side.staff_profile_id, booking_id, amount: rate,
                        notes: `Daily earnings for ${d} — ${why}`, work_date: d,
                    });
                    await client.query(
                        `UPDATE staff_daily_attendance
                         SET salary_status = 'PAID', salary_amount = $2, salary_transaction_id = $3,
                             revoked_at = NULL, revoked_by_user_id = NULL, revoked_by_name = NULL,
                             revoke_reason = NULL, reversal_transaction_id = NULL,
                             decided_by_user_id = $4, decided_by_name = $5, decided_at = NOW(), updated_at = NOW()
                         WHERE attendance_id = $1`,
                        [attendanceId, rate, txId, deciderUserId || null, deciderName]
                    );
                    await addNote(attendanceId);
                    break;
                }
                case 'REVERSE': {
                    const amount = Number(side.current_amount || 0);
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
                        [attendanceId, txId, deciderUserId || null, deciderName, why]
                    );
                    break;
                }
                case 'SKIP':
                case 'CREATE_SKIP': {
                    attendanceId = await ensureRow(side, d);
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
                        `SELECT 1 FROM booking_amount_corrections WHERE attendance_id = $1 LIMIT 1`, [attendanceId]
                    );
                    if (refs.rows.length) {
                        await client.query(
                            `UPDATE staff_daily_attendance SET salary_status = 'SKIPPED', salary_amount = NULL, updated_at = NOW() WHERE attendance_id = $1`,
                            [attendanceId]
                        );
                        await addNote(attendanceId);
                    } else {
                        await client.query(`DELETE FROM staff_daily_attendance WHERE attendance_id = $1`, [attendanceId]);
                        attendanceId = null;
                    }
                    break;
                }
                default:
                    break;
            }

            // Times: on the new handoff day the outgoing staff leaves and the incoming arrives at
            // the handoff moment. Every other day in the range is a full day (or no longer
            // theirs), so its times are cleared — except the staff member's own first-day in
            // time / last-day out time, which belong to their other handoffs.
            if (attendanceId) {
                const a = side.role === 'OUTGOING' ? outgoing : incoming;
                const isHandoff = day.owner === 'HANDOFF';
                const keepIn = d === a.start_date && side.role === 'OUTGOING';
                const keepOut = d === a.end_date && side.role === 'INCOMING';
                const inExpr = isHandoff && side.role === 'INCOMING' ? '$2::timestamptz' : keepIn ? 'in_time' : 'NULL::timestamptz';
                const outExpr = isHandoff && side.role === 'OUTGOING' ? '$2::timestamptz' : keepOut ? 'out_time' : 'NULL::timestamptz';
                await client.query(
                    `UPDATE staff_daily_attendance
                     SET in_time = ${inExpr}, out_time = ${outExpr},
                         hours_served = CASE WHEN (${inExpr}) IS NOT NULL AND (${outExpr}) IS NOT NULL
                             THEN ROUND((EXTRACT(EPOCH FROM ((${outExpr}) - (${inExpr}))) / 3600)::numeric, 2)
                             ELSE NULL END,
                         updated_at = NOW()
                     WHERE attendance_id = $1`,
                    isHandoff ? [attendanceId, handoffAt] : [attendanceId]
                );
            }
            applied.push({ service_date: d, role: side.role, name: side.name, action: side.action, delta: side.delta });
        }
    }

    return { ...preview, applied };
}

module.exports = { previewHandoffMove, applyHandoffMove };
