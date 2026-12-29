// services/closedBookingDays.js
//
// "Add days": care that was given before a closed booking's start or after its end, found out
// afterwards. The days go on the original booking with staff pay and a client invoice each, and the
// booking stays closed.
//
// Rules (enforced in preview AND again inside the apply transaction):
//   - COMPLETED or TERMINATED; live-in, or shift-based (one shift per submission).
//   - One unbroken run, entirely before the first day or after the last one, never in the future.
//   - A gap between the run and the booking is fine, however long. It is recorded as a finished
//     pause, so the timeline skips it and nothing on it is ever counted, paid or invoiced.
//   - Same staff member with no gap: their assignment is stretched. Otherwise a new, already
//     COMPLETED assignment is added. staff_profiles.current_status is never touched — they may be
//     working somewhere else today.
//   - Money moves only through decidePay / applyInvoiceDecision, never by writing ledger rows here.

const { conflictThreshold } = require('./staffAvailability');
const { isServiceDay } = require('./repeatDays');
const { httpError } = require('./closedBookings');
const { decidePay } = require('./undecidedDays');
const { releaseClosedBookingSurplus } = require('./bookingSurplus');
const { reconcileBookingDays } = require('./dayAllocation');

const MAX_DAYS = 31;
const LONG_GAP_DAYS = 60;
const ISO = /^\d{4}-\d{2}-\d{2}$/;
const ALLOWED_STATUSES = ['COMPLETED', 'TERMINATED'];
const ALLOWED_MODELS = ['LIVE_IN', 'SHIFT_BASED'];

const cents = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
const shift = (iso, n) => { const d = new Date(`${iso}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const diff = (a, b) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86400000);
const isRealDate = (s) => ISO.test(String(s || '')) && !Number.isNaN(Date.parse(`${s}T00:00:00Z`)) && shift(s, 0) === s;
const range = (from, to) => { const out = []; for (let d = from; d <= to; d = shift(d, 1)) out.push(d); return out; };
const businessToday = async (client) => (await client.query(`SELECT (DATE(NOW() AT TIME ZONE 'Asia/Colombo'))::text AS d`)).rows[0].d;

// The booking, its first and last care day, its staff and (shift-based) its shifts.
async function loadBooking(client, booking_id, lock) {
    const booking = (await client.query(
        `SELECT booking_id, booking_code, client_id, status, service_model, daily_rate, shift_rate, repeat_days,
                start_date::text AS start_date, actual_end_time::date::text AS end_date,
                COALESCE(wallet_earmarked, 0) AS wallet_earmarked
         FROM bookings WHERE booking_id = $1 ${lock ? 'FOR UPDATE' : ''}`,
        [booking_id]
    )).rows[0];
    if (!booking) throw httpError(404, 'Booking not found');

    const assignments = (await client.query(
        `SELECT a.assignment_id, a.staff_profile_id, a.shift_slot_id, a.status, a.daily_rate, a.added_after_close,
                a.service_start_date::text AS s, a.service_end_date::text AS e, sp.full_name, sp.staff_code
         FROM booking_staff_assignments a JOIN staff_profiles sp ON sp.staff_profile_id = a.staff_profile_id
         WHERE a.booking_id = $1 AND a.reschedule_id IS NULL AND a.status IN ('ACTIVE', 'COMPLETED') AND a.service_start_date IS NOT NULL
         ORDER BY a.service_start_date, a.assigned_on`,
        [booking_id]
    )).rows;
    const openPause = (await client.query(
        `SELECT pause_id, paused_date::text AS paused_date FROM booking_pauses
         WHERE booking_id = $1 AND resumed_at IS NULL ORDER BY paused_at DESC LIMIT 1`,
        [booking_id]
    )).rows[0] || null;

    const max = (list) => list.filter(Boolean).sort().pop() || null;
    const min = (list) => list.filter(Boolean).sort()[0] || null;
    const lastAssigned = max(assignments.map((a) => a.e));
    const endAnchor = max([booking.end_date, lastAssigned]);
    // Closed while paused: care stopped at the pause, not at the closing date.
    const lastDay = openPause && lastAssigned ? max([lastAssigned, openPause.paused_date]) : endAnchor;
    const firstDay = min([booking.start_date, ...assignments.map((a) => a.s)]);

    let slots = [];
    if (booking.service_model === 'SHIFT_BASED') {
        slots = (await client.query(
            `SELECT s.shift_slot_id, s.shift_number, s.label, s.start_time::text AS start_time, s.duration_hours, s.repeat_days,
                    p.pattern_id, p.effective_from_date::text AS effective_from, p.effective_to_date::text AS effective_to
             FROM booking_shift_slots s JOIN booking_shift_patterns p ON p.pattern_id = s.pattern_id
             WHERE p.booking_id = $1 AND p.status IN ('ACTIVE', 'SUPERSEDED')
             ORDER BY p.effective_from_date, p.created_at, s.shift_number`,
            [booking_id]
        )).rows;
    }
    return { booking, assignments, openPause, endAnchor, lastDay, firstDay, slots };
}

// Shifts of the pattern next to the added days: the first one before the start, the last one after the end.
const slotsFor = (slots, side) => {
    if (!slots.length) return [];
    const id = side === 'BEFORE' ? slots[0].pattern_id : slots[slots.length - 1].pattern_id;
    return slots.filter((s) => s.pattern_id === id);
};

/** What the Add days screen needs before any day is picked. */
async function getAddDaysOptions(client, booking_id) {
    const { booking, assignments, lastDay, firstDay, slots } = await loadBooking(client, booking_id, false);
    const staff = new Map();
    for (const a of assignments) {
        staff.set(a.staff_profile_id, { staff_profile_id: a.staff_profile_id, full_name: a.full_name, staff_code: a.staff_code, daily_rate: Number(a.daily_rate || 0) });
    }
    const pick = (a) => a && { staff_profile_id: a.staff_profile_id, full_name: a.full_name, staff_code: a.staff_code, daily_rate: Number(a.daily_rate || 0), shift_slot_id: a.shift_slot_id };
    const byEnd = [...assignments].sort((x, y) => String(x.e || '').localeCompare(String(y.e || '')));
    const slim = (s) => ({ shift_slot_id: s.shift_slot_id, shift_number: s.shift_number, label: s.label, start_time: s.start_time });
    return {
        booking_code: booking.booking_code, status: booking.status, service_model: booking.service_model,
        first_day: firstDay, last_day: lastDay, today: await businessToday(client), max_days: MAX_DAYS,
        client_rate: Number((booking.service_model === 'SHIFT_BASED' ? booking.shift_rate : booking.daily_rate) || 0),
        first_staff: pick(assignments[0]) || null, last_staff: pick(byEnd[byEnd.length - 1]) || null,
        booking_staff: [...staff.values()],
        shifts_before: slotsFor(slots, 'BEFORE').map(slim), shifts_after: slotsFor(slots, 'AFTER').map(slim),
    };
}

/**
 * Works out what adding the days would do. Writes nothing.
 * Returns { ok, blocks, notices, side, gap, days, totals, dates, assignment_plan, ... }.
 */
async function previewAddDays(client, { booking_id, staff_profile_id, from, to, shift_slot_id = null, staff_rate = null, days = null, lock = false }) {
    if (!isRealDate(from) || !isRealDate(to)) throw httpError(400, 'Choose the first and last day to add');
    if (!staff_profile_id) throw httpError(400, 'Choose a staff member');
    if (from > to) throw httpError(400, 'The last day is before the first day');

    const ctx = await loadBooking(client, booking_id, lock);
    const { booking, assignments, openPause, endAnchor, lastDay, firstDay, slots } = ctx;
    const isShift = booking.service_model === 'SHIFT_BASED';
    const blocks = [];
    const notices = [];
    const result = {
        ok: false, blocks, notices, side: null, gap: null, days: [], totals: null, dates: null, assignment_plan: null,
        booking: { booking_id: booking.booking_id, booking_code: booking.booking_code, status: booking.status, service_model: booking.service_model, client_id: booking.client_id },
        staff: null,
    };

    if (!ALLOWED_MODELS.includes(booking.service_model)) blocks.push('Days can only be added to live-in and shift-based bookings.');
    if (!ALLOWED_STATUSES.includes(booking.status)) blocks.push(`Days can only be added this way to a completed or terminated booking (this one is ${booking.status.toLowerCase()}).`);
    if (!firstDay || !lastDay) blocks.push('This booking has no start or end date to add days to.');
    const today = await businessToday(client);
    if (to > today) blocks.push("Days that haven't happened yet can't be added.");
    const count = diff(from, to) + 1;
    if (count > MAX_DAYS) blocks.push(`At most ${MAX_DAYS} days can be added at once (this is ${count}).`);
    if (blocks.length) return result;

    const staff = (await client.query(
        `SELECT staff_profile_id, full_name, staff_code, can_dual_book FROM staff_profiles WHERE staff_profile_id = $1`, [staff_profile_id]
    )).rows[0];
    if (!staff) throw httpError(404, 'Staff member not found');
    result.staff = { staff_profile_id: staff.staff_profile_id, full_name: staff.full_name, staff_code: staff.staff_code };

    // ── where the run sits ───────────────────────────────────────────────────────
    let side = to < firstDay ? 'BEFORE' : from > lastDay ? 'AFTER' : null;
    // Another shift worked on days that were already added after closing: the dates don't move again.
    const onAddedDays = !side && isShift && range(from, to).every((d) => assignments.some((a) => a.added_after_close && a.s <= d && a.e >= d));
    if (!side && !onAddedDays) {
        blocks.push(`These days overlap the booking (${firstDay} to ${lastDay}). Days can only be added entirely before it starts or after it ends.`);
        return result;
    }
    if (onAddedDays) side = 'WITHIN';
    result.side = side;

    let slot = null;
    if (isShift) {
        const allowed = side === 'WITHIN' ? slots : slotsFor(slots, side);
        slot = allowed.find((s) => s.shift_slot_id === shift_slot_id);
        if (!slot) {
            blocks.push(allowed.length ? 'Choose which shift was worked.' : 'This booking has no shift set up to add days to.');
            return result;
        }
        result.shift = { shift_slot_id: slot.shift_slot_id, shift_number: slot.shift_number, label: slot.label };
    }

    if (side !== 'WITHIN') {
        const gapFrom = side === 'AFTER' ? shift(lastDay, 1) : shift(to, 1);
        const gapTo = side === 'AFTER' ? shift(from, -1) : shift(firstDay, -1);
        if (gapFrom <= gapTo) {
            const n = diff(gapFrom, gapTo) + 1;
            result.gap = { from: gapFrom, to: gapTo, days: n };
            if (n > LONG_GAP_DAYS) notices.push(`There are ${n} days without care in between. A new booking may be clearer.`);
        }
    }

    // ── staff assignment ─────────────────────────────────────────────────────────
    const sameSlot = (a) => String(a.shift_slot_id || '') === String(slot?.shift_slot_id || '');
    const neighbour = side === 'AFTER' ? assignments.find((a) => sameSlot(a) && a.staff_profile_id === staff_profile_id && a.e === shift(from, -1))
        : side === 'BEFORE' ? assignments.find((a) => sameSlot(a) && a.staff_profile_id === staff_profile_id && a.s === shift(to, 1))
            : null;
    const rate = Number(staff_rate) > 0 ? cents(staff_rate)
        : Number(neighbour?.daily_rate || [...assignments].reverse().find((a) => a.staff_profile_id === staff_profile_id)?.daily_rate || 0);
    result.assignment_plan = neighbour
        ? { action: 'EXTEND', assignment_id: neighbour.assignment_id }
        : { action: 'CREATE', daily_rate: rate };

    const others = (await client.query(
        `SELECT b.booking_code, o.service_start_date::text AS s, o.service_end_date::text AS e
         FROM booking_staff_assignments o JOIN bookings b ON b.booking_id = o.booking_id
         WHERE o.staff_profile_id = $1 AND o.booking_id <> $2 AND o.status IN ('ACTIVE', 'SCHEDULED', 'COMPLETED')
           AND b.status <> 'CANCELLED' AND o.service_start_date <= $4::date AND (o.service_end_date IS NULL OR o.service_end_date >= $3::date)`,
        [staff_profile_id, booking_id, from, to]
    )).rows;
    // Leaving one booking and joining another on the same day is a normal hand-over, not a clash.
    const touching = others.filter((o) => (o.e === from && o.s < from) || (o.s === to && from < to) || (o.s === to && (!o.e || o.e > to)));
    const clashes = others.filter((o) => !touching.includes(o));
    if (clashes.length >= conflictThreshold(staff.can_dual_book)) {
        blocks.push(`${staff.full_name} was on ${[...new Set(clashes.map((o) => o.booking_code))].join(', ')} during these days.`);
    } else if (touching.length && !staff.can_dual_book) {
        notices.push(`${staff.full_name} was also on ${[...new Set(touching.map((o) => o.booking_code))].join(', ')} on one of these days. Check they are not paid twice for it.`);
    }
    const sameBooking = assignments.filter((a) => a.staff_profile_id === staff_profile_id && a.s <= to && (!a.e || a.e >= from));
    if (sameBooking.length && !staff.can_dual_book) blocks.push(`${staff.full_name} is already on another shift of this booking on these days.`);

    const leave = (await client.query(
        `SELECT start_date::text AS s, COALESCE(actual_return_date - 1, end_date)::text AS e FROM staff_leave_requests
         WHERE staff_profile_id = $1 AND status = 'APPROVED' AND start_date <= $3::date AND COALESCE(actual_return_date - 1, end_date) >= $2::date LIMIT 1`,
        [staff_profile_id, from, to]
    )).rows[0];
    if (leave) blocks.push(`${staff.full_name} was on approved leave from ${leave.s} to ${leave.e}.`);

    // ── anything already recorded on these days ──────────────────────────────────
    const att = (await client.query(
        `SELECT DISTINCT service_date::text AS d FROM staff_daily_attendance
         WHERE booking_id = $1 AND service_date BETWEEN $2::date AND $3::date AND ($4::uuid IS NULL OR shift_slot_id = $4::uuid) ORDER BY 1`,
        [booking_id, from, to, slot?.shift_slot_id || null]
    )).rows.map((r) => r.d);
    const inv = (await client.query(
        `SELECT DISTINCT service_date::text AS d FROM booking_daily_invoices
         WHERE booking_id = $1 AND service_date BETWEEN $2::date AND $3::date AND status <> 'PENDING' AND ($4::uuid IS NULL OR shift_slot_id = $4::uuid) ORDER BY 1`,
        [booking_id, from, to, slot?.shift_slot_id || null]
    )).rows.map((r) => r.d);
    if (att.length) blocks.push(`Staff attendance is already recorded on ${att.join(', ')}.`);
    if (inv.length) blocks.push(`A client invoice was already decided on ${inv.join(', ')}. If it was revoked, use Undo revoke instead.`);

    // ── per-day decisions ────────────────────────────────────────────────────────
    const repeat = isShift ? slot.repeat_days : booking.repeat_days;
    const clientRate = Number((isShift ? booking.shift_rate : booking.daily_rate) || 0);
    const given = new Map();
    for (const d of days || []) {
        const key = String(d?.service_date || '').slice(0, 10);
        if (key < from || key > to) throw httpError(400, `${key || 'A day'} is outside ${from} to ${to}`);
        if (given.has(key)) throw httpError(400, `${key} was sent twice`);
        given.set(key, d);
    }
    const amountOf = (value, fallback, on, what, d) => {
        if (!on) return 0;
        const n = value === undefined || value === null || value === '' ? fallback : Number(value);
        if (!(n > 0)) { blocks.push(`Enter ${what} for ${d}.`); return 0; }
        return cents(n);
    };
    let offDays = 0;
    for (const d of range(from, to)) {
        const g = given.get(d);
        // Off days of a weekly-repeat booking are left out unless the admin sent a decision for them.
        if (!g && !isServiceDay(repeat, d)) { offDays += 1; continue; }
        const pay = g ? g.pay === true : true;
        const invoice = g ? g.invoice === true : true;
        result.days.push({
            service_date: d, pay, amount: amountOf(g?.amount, rate, pay, 'a staff pay amount', d),
            invoice, invoice_amount: amountOf(g?.invoice_amount, clientRate, invoice, 'an invoice amount', d),
        });
    }
    if (offDays) notices.push(`${offDays} day${offDays === 1 ? ' is' : 's are'} not on this booking's weekly schedule, so nothing is recorded for ${offDays === 1 ? 'it' : 'them'}.`);
    if (!result.days.some((d) => d.pay || d.invoice)) blocks.push('Every day is turned off, so there is nothing to add.');

    // ── money and dates ──────────────────────────────────────────────────────────
    const staffPay = cents(result.days.reduce((s, d) => s + d.amount, 0));
    const invoiced = cents(result.days.reduce((s, d) => s + d.invoice_amount, 0));
    const wallet = (await client.query(
        `SELECT COALESCE(cp.wallet_balance, 0) AS balance,
                (SELECT COALESCE(SUM(wallet_earmarked), 0) FROM bookings WHERE client_id = cp.client_profile_id) AS reserved
         FROM client_profiles cp WHERE cp.client_profile_id = $1`, [booking.client_id]
    )).rows[0] || { balance: 0, reserved: 0 };
    const free = Math.max(Number(wallet.balance) - Number(wallet.reserved), 0);
    const covered = cents(Math.min(invoiced, Math.min(Number(wallet.balance), Number(booking.wallet_earmarked) + free)));
    result.totals = { staff_pay: staffPay, invoiced, wallet_covers: covered, left_owing: cents(invoiced - covered) };
    result.dates = {
        from: { first_day: firstDay, last_day: lastDay },
        to: { first_day: side === 'BEFORE' ? from : firstDay, last_day: side === 'AFTER' ? to : lastDay },
    };
    result.ok = blocks.length === 0;
    Object.defineProperty(result, '_ctx', { value: { ...ctx, slot, neighbour, rate, endAnchor, openPause }, enumerable: false });
    return result;
}

/** Applies the change on the caller's open transaction. Re-runs the preview with the booking locked. */
async function applyAddDays(client, { booking_id, staff_profile_id, from, to, shift_slot_id = null, staff_rate = null, days, reason, expected, user_id, deciderName }) {
    const why = String(reason || '').trim();
    if (!why) throw httpError(400, 'A reason is required');
    if (!Array.isArray(days) || !days.length) throw httpError(400, 'Decide each day before saving');
    // Lazy: bookingController pulls in most of the app and would make a require cycle at load time.
    const { applyInvoiceDecision } = require('../controllers/bookingController')._internal;

    const preview = await previewAddDays(client, { booking_id, staff_profile_id, from, to, shift_slot_id, staff_rate, days, lock: true });
    const stale = expected && preview.dates && (
        expected.first_day !== preview.dates.from.first_day || expected.last_day !== preview.dates.from.last_day
        || Math.abs(Number(expected.staff_pay) - preview.totals.staff_pay) > 0.005
        || Math.abs(Number(expected.invoiced) - preview.totals.invoiced) > 0.005);
    if (stale) throw httpError(409, 'This booking changed since you opened it. Close this window and try again.');
    if (!preview.ok) throw httpError(409, preview.blocks[0]);

    const { slot, neighbour, rate, endAnchor, openPause } = preview._ctx;
    const note = `Added after the booking was closed: ${why}`;

    // 1. The staff member's assignment.
    let assignmentId = neighbour?.assignment_id;
    if (neighbour) {
        await client.query(
            `UPDATE booking_staff_assignments
             SET service_start_date = LEAST(service_start_date, $2::date), service_end_date = GREATEST(service_end_date, $3::date), updated_at = NOW()
             WHERE assignment_id = $1`,
            [assignmentId, from, to]
        );
    } else {
        assignmentId = (await client.query(
            `INSERT INTO booking_staff_assignments
                (booking_id, staff_profile_id, shift_slot_id, assigned_on, assigned_by, daily_rate, service_start_date, service_end_date,
                 amount_allocated, status, notes, added_after_close)
             VALUES ($1, $2, $3, NOW(), $4, $5, $6, $7, 0, 'COMPLETED', $8, true) RETURNING assignment_id`,
            [booking_id, staff_profile_id, slot?.shift_slot_id || null, user_id || null, rate, from, to, note]
        )).rows[0].assignment_id;
    }

    // 2. The booking's own dates, and its shift pattern's.
    if (preview.side === 'BEFORE') {
        await client.query(`UPDATE bookings SET start_date = $2::date WHERE booking_id = $1`, [booking_id, from]);
        if (slot) await client.query(`UPDATE booking_shift_patterns SET effective_from_date = LEAST(effective_from_date, $2::date) WHERE pattern_id = $1`, [slot.pattern_id, from]);
    } else if (preview.side === 'AFTER') {
        // The time of day the booking ended at is kept.
        if (to > endAnchor) {
            await client.query(
                `UPDATE bookings SET actual_end_time = COALESCE(actual_end_time, $3::date) + ($2::int * interval '1 day') WHERE booking_id = $1`,
                [booking_id, diff(endAnchor, to), endAnchor]
            );
        }
        if (slot) await client.query(`UPDATE booking_shift_patterns SET effective_to_date = GREATEST(effective_to_date, $2::date) WHERE pattern_id = $1 AND effective_to_date IS NOT NULL`, [slot.pattern_id, to]);
    }

    // 3. The gap, as a pause that is already over.
    if (preview.side === 'AFTER' && openPause) {
        await client.query(
            `UPDATE booking_pauses SET resumed_date = $2, resumed_by = $3, resumed_by_name = $4, resumed_at = NOW() WHERE pause_id = $1`,
            [openPause.pause_id, from, user_id || null, deciderName]
        );
    } else if (preview.gap) {
        await client.query(
            `INSERT INTO booking_pauses (booking_id, paused_date, reason, paused_by, paused_by_name, resumed_date, resumed_by, resumed_by_name, resumed_at)
             VALUES ($1, $2, $3, $4, $5, $6, $4, $5, NOW())`,
            [booking_id, shift(preview.gap.from, -1), `No care between ${preview.gap.from} and ${preview.gap.to} (days added after closing)`,
                user_id || null, deciderName, shift(preview.gap.to, 1)]
        );
    }

    // 4. Each day's pay and invoice.
    for (const d of preview.days) {
        await decidePay(client, {
            booking_id, assignment_id: assignmentId, service_date: d.service_date, shift_slot_id: slot?.shift_slot_id || null,
            pay: d.pay, amount: d.amount, note, deciderUserId: user_id, deciderName,
        });
        await applyInvoiceDecision(client, {
            booking_id, service_date: d.service_date, approve: d.invoice, amount: d.invoice ? d.invoice_amount : undefined,
            shift_slot_id: slot?.shift_slot_id || undefined, deciderUserId: user_id, deciderName,
        });
    }

    // 5. Money the booking already held may have covered the new days, making the wallet draw above
    //    a surplus: give it back, then line the payments up with the days.
    const surplus = await releaseClosedBookingSurplus(client, booking_id);
    await reconcileBookingDays(client, booking_id);

    return { ...preview, assignment_id: assignmentId, surplus_released: surplus };
}

module.exports = { getAddDaysOptions, previewAddDays, applyAddDays, MAX_DAYS };
