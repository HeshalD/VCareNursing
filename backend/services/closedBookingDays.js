// services/closedBookingDays.js
//
// "Add days": care that was given on days a closed booking doesn't cover, found out afterwards.
// The days go on the original booking with staff pay and client invoices, and it stays closed.
//
// The unit is one day (live-in) or one shift on one day (shift-based):
//   { service_date, shift_slot_id, invoice, invoice_amount, staff: [{ staff_profile_id, pay, amount, in_time, out_time }] }
//
// Rules (enforced in preview AND again inside the apply transaction):
//   - COMPLETED or TERMINATED; live-in or shift-based; never a day in the future.
//   - Any day or shift with no staff member on it: before the start, after the end, or an empty
//     one in between. Also a weekly day off inside the booking, unless it already has a record.
//     The days can be scattered.
//   - Live-in: up to two staff on a day (a handover), and still one client invoice.
//   - Days left empty outside the booking are recorded as finished pauses, so the timeline skips
//     them. A pause that a chosen day falls in is split around that day.
//   - Days in a row for the same person stretch the assignment next to them, or make one new,
//     already COMPLETED assignment. staff_profiles.current_status is never touched — they may be
//     working somewhere else today.
//   - In and out times are only a record. They never change an amount.
//   - Money moves only through decidePay / applyInvoiceDecision, never by writing ledger rows here.

const { conflictThreshold } = require('./staffAvailability');
const { isServiceDay } = require('./repeatDays');
const { httpError } = require('./closedBookings');
const { decidePay, findUndecidedDays, RECORDS_START } = require('./undecidedDays');
const { releaseClosedBookingSurplus } = require('./bookingSurplus');
const { reconcileBookingDays } = require('./dayAllocation');

const MAX_DAYS = 31;
const LONG_GAP_DAYS = 60;
const ISO = /^\d{4}-\d{2}-\d{2}$/;
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ALLOWED_STATUSES = ['COMPLETED', 'TERMINATED'];
const ALLOWED_MODELS = ['LIVE_IN', 'SHIFT_BASED'];

const cents = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
const shift = (iso, n) => { const d = new Date(`${iso}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const diff = (a, b) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86400000);
const dmy = (iso) => `${iso.slice(8)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}`;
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
    const pauses = (await client.query(
        `SELECT pause_id, paused_date::text AS paused_date, resumed_at IS NOT NULL AS finished,
                COALESCE(resumed_date, (resumed_at AT TIME ZONE 'Asia/Colombo')::date)::text AS resumed_date
         FROM booking_pauses WHERE booking_id = $1 ORDER BY paused_at DESC`,
        [booking_id]
    )).rows;
    const openPause = pauses.find((p) => !p.finished) || null;
    // Days that already hold a record, even if no staff member covers them.
    const recorded = (await client.query(
        `SELECT DISTINCT service_date::text AS d, shift_slot_id, 'attendance' AS kind FROM staff_daily_attendance WHERE booking_id = $1
         UNION SELECT DISTINCT service_date::text, shift_slot_id, 'invoice' FROM booking_daily_invoices WHERE booking_id = $1 AND status <> 'PENDING'`,
        [booking_id]
    )).rows;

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
    return { booking, assignments, pauses, openPause, recorded, endAnchor, lastDay, firstDay, slots };
}

// The shifts that ran on a date: its own pattern's, or the nearest one's outside every pattern.
function slotsOn(ctx, d) {
    if (!ctx.slots.length) return [];
    const started = ctx.slots.filter((s) => s.effective_from <= d);
    const running = started.filter((s) => !s.effective_to || s.effective_to >= d);
    const pick = running[running.length - 1] || started[started.length - 1] || ctx.slots[0];
    return ctx.slots.filter((s) => s.pattern_id === pick.pattern_id);
}

// Rows without a shift cover the whole day, whichever way the booking runs now.
const touches = (ctx, rowSlot, slotId) => ctx.booking.service_model !== 'SHIFT_BASED' || !rowSlot || rowSlot === slotId;
const isCovered = (ctx, d, slotId) => ctx.assignments.some((a) => a.s <= d && (a.e || ctx.endAnchor || d) >= d && touches(ctx, a.shift_slot_id, slotId));
const recordOn = (ctx, d, slotId) => ctx.recorded.find((r) => r.d === d && touches(ctx, r.shift_slot_id, slotId)) || null;
const worksOn = (ctx, d, slot) => isServiceDay(slot ? slot.repeat_days : ctx.booking.repeat_days, d);
// A weekly day off is not taken by the assignment that runs across it.
const isTaken = (ctx, d, slot) => isCovered(ctx, d, slot?.shift_slot_id) && worksOn(ctx, d, slot);

/** What the Add days screen needs: the calendar, the shifts, and who worked when (for the defaults). */
async function getAddDaysOptions(client, booking_id) {
    const ctx = await loadBooking(client, booking_id, false);
    const { booking, assignments, lastDay, firstDay, slots } = ctx;
    const isShift = booking.service_model === 'SHIFT_BASED';
    const today = await businessToday(client);
    const slim = (s) => ({ shift_slot_id: s.shift_slot_id, shift_number: s.shift_number, label: s.label, start_time: s.start_time, duration_hours: Number(s.duration_hours || 0), repeat_days: s.repeat_days });

    // locked[date]: BOOKED | MISSED (on the booking, never decided) | DECIDED (empty, but has a record).
    // off_days: dates inside the booking that can be added but are normally a day off.
    // free_shifts[date]: the shifts nobody is on, for the dates inside the booking.
    const locked = {};
    const offDays = [];
    const freeShifts = {};
    if (firstDay && lastDay) {
        const missed = new Set((await findUndecidedDays(client, { booking_id, through: today })).map((d) => d.service_date));
        const outside = ctx.recorded.map((r) => r.d).filter((d) => d < firstDay || d > lastDay);
        for (const d of [...range(firstDay, lastDay), ...new Set(outside)]) {
            const units = isShift ? slotsOn(ctx, d) : [null];
            const free = units.filter((s) => !isTaken(ctx, d, s) && !recordOn(ctx, d, s?.shift_slot_id));
            const onlyOff = free.length > 0 && free.every((s) => !worksOn(ctx, d, s));
            // A missed day is decided first, before a shift that was off that day can be added to it.
            if (free.length && !(onlyOff && missed.has(d))) {
                if (isShift) freeShifts[d] = free.map((s) => s.shift_slot_id);
                if (onlyOff && free.length === units.length) offDays.push(d);
                continue;
            }
            const covered = units.some((s) => isCovered(ctx, d, s?.shift_slot_id));
            locked[d] = missed.has(d) ? 'MISSED' : !covered ? 'DECIDED' : 'BOOKED';
        }
    }
    const staff = new Map();
    for (const a of assignments) staff.set(a.staff_profile_id, { staff_profile_id: a.staff_profile_id, full_name: a.full_name, staff_code: a.staff_code, daily_rate: Number(a.daily_rate || 0) });
    return {
        booking_code: booking.booking_code, status: booking.status, service_model: booking.service_model, repeat_days: booking.repeat_days,
        first_day: firstDay, last_day: lastDay, today, max_days: MAX_DAYS,
        client_rate: Number((isShift ? booking.shift_rate : booking.daily_rate) || 0),
        booking_staff: [...staff.values()],
        assignments: assignments.map((a) => ({
            staff_profile_id: a.staff_profile_id, daily_rate: Number(a.daily_rate || 0), start: a.s, end: a.e,
            shift_number: slots.find((s) => s.shift_slot_id === a.shift_slot_id)?.shift_number || null,
        })),
        locked, off_days: offDays, free_shifts: freeShifts, shifts: slots.map(slim),
        shifts_before: firstDay ? slotsOn(ctx, shift(firstDay, -1)).map((s) => s.shift_slot_id) : [],
        shifts_after: lastDay ? slotsOn(ctx, shift(lastDay, 1)).map((s) => s.shift_slot_id) : [],
    };
}

const unitKey = (u) => `${u.service_date}|${u.shift_slot_id || ''}`;

// The request's days, checked for shape. Anything wrong here is a broken request, not a rule.
function readUnits(days, isShift) {
    if (!Array.isArray(days) || !days.length) throw httpError(400, 'Choose at least one day to add');
    const seen = new Set();
    const units = days.map((d) => {
        const service_date = String(d?.service_date || '');
        if (!isRealDate(service_date)) throw httpError(400, 'One of the days is not a valid date');
        const staff = Array.isArray(d.staff) ? d.staff : [];
        for (const id of [d.shift_slot_id, ...staff.map((s) => s?.staff_profile_id)]) if (id && !UUID.test(id)) throw httpError(400, 'Invalid ID');
        for (const time of staff.flatMap((s) => [s?.in_time, s?.out_time])) if (time && !TIME.test(time)) throw httpError(400, `Times must look like 08:30 (${dmy(service_date)})`);
        const unit = {
            service_date, shift_slot_id: isShift ? d.shift_slot_id || null : null,
            invoice: d.invoice === true, invoice_amount: d.invoice_amount,
            staff: staff.map((s) => ({ staff_profile_id: s?.staff_profile_id || null, pay: s?.pay === true, amount: s?.amount, in_time: s?.in_time || null, out_time: s?.out_time || null })),
        };
        if (seen.has(unitKey(unit))) throw httpError(400, `${dmy(service_date)} was sent twice`);
        seen.add(unitKey(unit));
        return unit;
    });
    return units.sort((a, b) => unitKey(a).localeCompare(unitKey(b)));
}

// Wall-clock times to timestamps. A shift that ends at or before its start ends the next morning.
function timesOf(unit, s) {
    const at = (d, hm) => `${d}T${hm}:00+05:30`;
    const overnight = unit.shift_slot_id && s.in_time && s.out_time && s.out_time <= s.in_time;
    const inAt = s.in_time ? at(unit.service_date, s.in_time) : null;
    const outAt = s.out_time ? at(overnight ? shift(unit.service_date, 1) : unit.service_date, s.out_time) : null;
    return inAt || outAt ? { in_time: inAt, out_time: outAt, hours: inAt && outAt ? cents((Date.parse(outAt) - Date.parse(inAt)) / 3600000) : null } : null;
}

// Stretches of days in `from`..`to` that are not in `on`.
function emptyRuns(from, to, on) {
    const out = [];
    for (const d of range(from, to)) {
        if (on.has(d)) continue;
        const last = out[out.length - 1];
        if (last && last.to === shift(d, -1)) last.to = d; else out.push({ from: d, to: d });
    }
    return out;
}

// How the booking's pauses change, and the empty days outside the booking (shown to the admin).
function planPauses(ctx, dates) {
    const { firstDay, lastDay, booking } = ctx;
    const on = new Set(dates);
    const plan = { insert: [], update: [], gaps: [] };
    const isDayOff = (d) => (booking.service_model === 'SHIFT_BASED' ? slotsOn(ctx, d) : [null]).every((s) => !worksOn(ctx, d, s));
    const addGaps = (points) => {
        for (let i = 1; i < points.length; i += 1) {
            const [from, to] = [shift(points[i - 1], 1), shift(points[i], -1)];
            if (from <= to && !range(from, to).every(isDayOff)) { plan.gaps.push({ from, to, days: diff(from, to) + 1 }); plan.insert.push({ from, to }); }
        }
    };
    addGaps([...dates.filter((d) => d < firstDay), firstDay]);

    for (const p of ctx.pauses) {
        const from = p.finished ? shift(p.paused_date, 1) : shift(p.paused_date > lastDay ? p.paused_date : lastDay, 1);
        const to = p.finished ? shift(p.resumed_date, -1) : dates[dates.length - 1];
        const hits = dates.filter((d) => d >= from && d <= to);
        if (!hits.length) continue;
        const runs = emptyRuns(from, to, on);
        if (p.finished) {
            // Nothing left of it: the row stays, covering no days.
            const [first, ...rest] = runs;
            plan.update.push({ pause_id: p.pause_id, paused_date: first ? shift(first.from, -1) : p.paused_date, resumed_date: shift(first ? first.to : p.paused_date, 1) });
            plan.insert.push(...rest);
        } else {
            // Closed while paused: that pause now starts after the last added day.
            plan.update.push({ pause_id: p.pause_id, paused_date: hits[hits.length - 1], resumed_date: null });
            plan.insert.push(...runs);
            plan.gaps.push(...runs.map((r) => ({ ...r, days: diff(r.from, r.to) + 1 })));
        }
    }
    if (!ctx.openPause) addGaps([lastDay, ...dates.filter((d) => d > lastDay)]);
    return plan;
}

// One staff member's days in a row on one shift. Weekly days off in between don't break the row.
function planAssignments(ctx, units) {
    const byPerson = new Map();
    for (const u of units) {
        for (const s of u.staff) {
            const key = `${s.staff_profile_id}|${u.shift_slot_id || ''}`;
            if (!byPerson.has(key)) byPerson.set(key, []);
            byPerson.get(key).push({ d: u.service_date, slot: u.slot, s });
        }
    }
    const joined = (a, b, slot) => a < b && range(shift(a, 1), shift(b, -1)).every((d) => !worksOn(ctx, d, slot) && !isCovered(ctx, d, slot?.shift_slot_id));
    const runs = [];
    for (const list of byPerson.values()) {
        const { slot, s: { staff_profile_id } } = list[0];
        let run = null;
        for (const { d, s } of list) {
            if (!run || !joined(run.to, d, slot)) { run = { staff_profile_id, slot, from: d, to: d, amounts: [] }; runs.push(run); }
            run.to = d;
            if (s.pay && s.amount > 0) run.amounts.push(s.amount);
        }
    }
    for (const run of runs) {
        const mine = ctx.assignments.filter((a) => a.staff_profile_id === run.staff_profile_id);
        const next = mine.filter((a) => (a.shift_slot_id || null) === (run.slot?.shift_slot_id || null))
            // Already running across these days (weekly days off), or right next to them.
            .find((a) => (a.s <= run.to && (a.e || ctx.endAnchor) >= run.from) || (a.e && joined(a.e, run.from, run.slot)) || joined(run.to, a.s, run.slot));
        run.extend = next?.assignment_id || null;
        // Their usual rate when it was paid on any of these days, otherwise the most common amount.
        const usual = Number(mine[mine.length - 1]?.daily_rate || 0);
        const count = (n) => run.amounts.filter((x) => x === n).length;
        run.rate = !run.amounts.length || run.amounts.includes(usual) ? usual : [...run.amounts].sort((a, b) => count(b) - count(a))[0];
    }
    return runs;
}

// Reasons a person can't have worked these days: another booking, another shift here, or leave.
async function checkStaff(client, ctx, { person, units, booking_id, issue, notices }) {
    const mine = units.filter((u) => u.staff.some((s) => s.staff_profile_id === person.staff_profile_id));
    const dates = mine.map((u) => u.service_date);
    const span = [person.staff_profile_id, dates[0], dates[dates.length - 1]];
    const others = (await client.query(
        `SELECT b.booking_code, o.service_start_date::text AS s, o.service_end_date::text AS e
         FROM booking_staff_assignments o JOIN bookings b ON b.booking_id = o.booking_id
         WHERE o.staff_profile_id = $1 AND o.booking_id <> $4 AND o.status IN ('ACTIVE', 'SCHEDULED', 'COMPLETED')
           AND b.status <> 'CANCELLED' AND o.service_start_date <= $3::date AND (o.service_end_date IS NULL OR o.service_end_date >= $2::date)`,
        [...span, booking_id]
    )).rows;
    const leaves = (await client.query(
        `SELECT start_date::text AS s, COALESCE(actual_return_date - 1, end_date)::text AS e FROM staff_leave_requests
         WHERE staff_profile_id = $1 AND status = 'APPROVED' AND start_date <= $3::date AND COALESCE(actual_return_date - 1, end_date) >= $2::date`, span
    )).rows;
    const names = (list) => [...new Set(list.map((o) => o.booking_code))].join(', ');
    const handover = new Map();
    for (const u of mine) {
        const d = u.service_date;
        const say = (message) => issue(u, message, person.staff_profile_id);
        const here = others.filter((o) => o.s <= d && (!o.e || o.e >= d));
        // Leaving one booking and joining another on the same day is a normal hand-over, not a clash.
        const touching = here.filter((o) => (o.e === d && o.s < d && !dates.includes(shift(d, -1)))
            || (o.s === d && !dates.includes(shift(d, 1)) && (dates.includes(shift(d, -1)) || !o.e || o.e > d)));
        const clashes = here.filter((o) => !touching.includes(o));
        if (clashes.length >= conflictThreshold(person.can_dual_book)) say(`${person.full_name} was on ${names(clashes)} that day.`);
        else if (touching.length && !person.can_dual_book) handover.set(names(touching), [...(handover.get(names(touching)) || []), dmy(d)]);
        const leave = leaves.find((l) => l.s <= d && l.e >= d);
        if (leave) say(`${person.full_name} was on approved leave (${dmy(leave.s)} to ${dmy(leave.e)}).`);
        const twice = dates.filter((x) => x === d).length > 1 || ctx.assignments.some((a) => a.staff_profile_id === person.staff_profile_id && a.s <= d && (a.e || d) >= d
            && worksOn(ctx, d, ctx.slots.find((s) => s.shift_slot_id === a.shift_slot_id)));
        if (twice && u.shift_slot_id && !person.can_dual_book) say(`${person.full_name} is already on another shift of this booking that day.`);
    }
    for (const [codes, days] of handover) notices.push(`${person.full_name} was also on ${codes} on ${days.join(', ')}. Check they are not paid twice for it.`);
}

/**
 * Works out what adding the days would do. Writes nothing.
 * Returns { ok, blocks, issues, notices, days, gaps, totals, dates }: `blocks` are about the whole
 * request, `issues` belong to one day ({ service_date, shift_slot_id, staff_profile_id, message }).
 */
async function previewAddDays(client, { booking_id, days, lock = false }) {
    const ctx = await loadBooking(client, booking_id, lock);
    const { booking, firstDay, lastDay } = ctx;
    const isShift = booking.service_model === 'SHIFT_BASED';
    const units = readUnits(days, isShift);
    const dates = [...new Set(units.map((u) => u.service_date))];
    const blocks = [];
    const issues = [];
    const notices = [];
    const issue = (u, message, staff_profile_id = null) => issues.push({ service_date: u.service_date, shift_slot_id: u.shift_slot_id, staff_profile_id, message });
    const result = {
        ok: false, blocks, issues, notices, days: units, gaps: [], totals: null, dates: null,
        booking: { booking_id: booking.booking_id, booking_code: booking.booking_code, status: booking.status, service_model: booking.service_model, client_id: booking.client_id },
    };

    if (!ALLOWED_MODELS.includes(booking.service_model)) blocks.push('Days can only be added to live-in and shift-based bookings.');
    if (!ALLOWED_STATUSES.includes(booking.status)) blocks.push(`Days can only be added this way to a completed or terminated booking (this one is ${booking.status.toLowerCase()}).`);
    if (!firstDay || !lastDay) blocks.push('This booking has no start or end date to add days to.');
    if (dates[dates.length - 1] > await businessToday(client)) blocks.push("Days that haven't happened yet can't be added.");
    if (dates.length > MAX_DAYS) blocks.push(`At most ${MAX_DAYS} days can be added at once (this is ${dates.length}).`);
    if (blocks.length) return result;

    // ── each day or shift on its own ─────────────────────────────────────────────
    const clientRate = Number((isShift ? booking.shift_rate : booking.daily_rate) || 0);
    const amountOf = (value, on, missing) => {
        if (!on) return 0;
        const n = Number(value);
        if (!(n > 0)) { missing(); return 0; }
        return cents(n);
    };
    const people = new Map((await client.query(
        `SELECT staff_profile_id, full_name, staff_code, can_dual_book FROM staff_profiles WHERE staff_profile_id = ANY($1::uuid[])`,
        [[...new Set(units.flatMap((u) => u.staff.map((s) => s.staff_profile_id)).filter(Boolean))]]
    )).rows.map((p) => [p.staff_profile_id, p]));
    const offDays = [];
    for (const u of units) {
        u.slot = isShift ? slotsOn(ctx, u.service_date).find((s) => s.shift_slot_id === u.shift_slot_id) || null : null;
        if (isShift && !u.slot) { issue(u, 'Choose which shift was worked.'); u.staff = []; u.invoice = false; u.invoice_amount = 0; continue; }
        const record = recordOn(ctx, u.service_date, u.shift_slot_id);
        if (isTaken(ctx, u.service_date, u.slot)) issue(u, `This ${isShift ? 'shift' : 'day'} is already on the booking.`);
        else if (record) issue(u, record.kind === 'invoice' ? 'A client invoice was already decided here. If it was revoked, use Undo revoke instead.' : 'Staff attendance is already recorded here.');
        if (!worksOn(ctx, u.service_date, u.slot)) offDays.push(u.service_date);

        if (!u.staff.length || u.staff.some((s) => !people.has(s.staff_profile_id))) issue(u, 'Choose a staff member.');
        if (u.staff.length > (isShift ? 1 : 2)) issue(u, isShift ? 'Only one staff member can be on a shift.' : 'At most two staff members can be on one day.');
        if (new Set(u.staff.map((s) => s.staff_profile_id)).size < u.staff.length) issue(u, 'The same staff member is on this day twice.');
        u.staff = u.staff.filter((s) => people.has(s.staff_profile_id));
        for (const s of u.staff) {
            const p = people.get(s.staff_profile_id);
            Object.assign(s, { full_name: p.full_name, staff_code: p.staff_code });
            s.amount = amountOf(s.amount, s.pay, () => issue(u, `Enter the pay amount for ${p.full_name}.`, s.staff_profile_id));
            s.times = timesOf(u, s);
            if (s.times?.hours !== null && s.times?.hours <= 0) issue(u, `${p.full_name}'s out time is before the in time.`, s.staff_profile_id);
        }
        const given = u.invoice_amount === undefined || u.invoice_amount === null || u.invoice_amount === '' ? clientRate : u.invoice_amount;
        u.invoice_amount = amountOf(given, u.invoice, () => issue(u, 'Enter the invoice amount.'));
    }
    for (const person of people.values()) await checkStaff(client, ctx, { person, units, booking_id, issue, notices });
    if (!units.some((u) => u.invoice || u.staff.some((s) => s.pay))) blocks.push('Nothing is paid or invoiced, so there is nothing to add.');

    const listed = (list) => [...new Set(list)].map(dmy).join(', ');
    if (offDays.length) notices.push(`${listed(offDays)}: normally a day off on this booking. Check it was really worked.`);
    const early = dates.filter((d) => d < RECORDS_START && d > firstDay);
    if (early.length) notices.push(`${listed(early)}: daily records only start on ${dmy(RECORDS_START)}. Check the client wasn't already charged and the staff member paid.`);

    // ── money and dates ──────────────────────────────────────────────────────────
    const pausePlan = planPauses(ctx, dates);
    result.gaps = pausePlan.gaps;
    for (const g of result.gaps) if (g.days > LONG_GAP_DAYS) notices.push(`There are ${g.days} days without care from ${dmy(g.from)} to ${dmy(g.to)}. A new booking may be clearer.`);
    const staffPay = cents(units.reduce((n, u) => n + u.staff.reduce((m, s) => m + s.amount, 0), 0));
    const invoiced = cents(units.reduce((n, u) => n + u.invoice_amount, 0));
    const wallet = (await client.query(
        `SELECT COALESCE(cp.wallet_balance, 0) AS balance,
                (SELECT COALESCE(SUM(wallet_earmarked), 0) FROM bookings WHERE client_id = cp.client_profile_id) AS reserved
         FROM client_profiles cp WHERE cp.client_profile_id = $1`, [booking.client_id]
    )).rows[0] || { balance: 0, reserved: 0 };
    const free = Math.max(Number(wallet.balance) - Number(wallet.reserved), 0);
    const covered = cents(Math.min(invoiced, Math.min(Number(wallet.balance), Number(booking.wallet_earmarked) + free)));
    result.totals = { staff_pay: staffPay, invoiced, wallet_covers: covered, left_owing: cents(invoiced - covered), kept: cents(invoiced - staffPay) };
    const [first, last] = [dates[0], dates[dates.length - 1]];
    result.dates = {
        from: { first_day: firstDay, last_day: lastDay },
        to: { first_day: first < firstDay ? first : firstDay, last_day: last > lastDay ? last : lastDay },
    };
    result.ok = !blocks.length && !issues.length;
    Object.defineProperty(result, '_ctx', { value: { ...ctx, pausePlan }, enumerable: false });
    return result;
}

/** Applies the change on the caller's open transaction. Re-runs the preview with the booking locked. */
async function applyAddDays(client, { booking_id, days, reason, expected, user_id, deciderName }) {
    const why = String(reason || '').trim();
    if (!why) throw httpError(400, 'A reason is required');
    // Lazy: bookingController pulls in most of the app and would make a require cycle at load time.
    const { applyInvoiceDecision } = require('../controllers/bookingController')._internal;

    const preview = await previewAddDays(client, { booking_id, days, lock: true });
    const stale = expected && preview.dates && (
        expected.first_day !== preview.dates.from.first_day || expected.last_day !== preview.dates.from.last_day
        || Math.abs(Number(expected.staff_pay) - preview.totals.staff_pay) > 0.005
        || Math.abs(Number(expected.invoiced) - preview.totals.invoiced) > 0.005);
    if (stale) throw httpError(409, 'This booking changed since you opened it. Close this window and try again.');
    if (!preview.ok) throw httpError(409, preview.blocks[0] || `${dmy(preview.issues[0].service_date)}: ${preview.issues[0].message}`);

    const ctx = preview._ctx;
    const note = `Added after the booking was closed: ${why}`;

    // 1. The staff assignments.
    const runs = planAssignments(ctx, preview.days);
    for (const run of runs) {
        if (run.extend) {
            await client.query(
                `UPDATE booking_staff_assignments
                 SET service_start_date = LEAST(service_start_date, $2::date), service_end_date = GREATEST(COALESCE(service_end_date, $4::date), $3::date), updated_at = NOW()
                 WHERE assignment_id = $1`,
                [run.extend, run.from, run.to, ctx.endAnchor]
            );
            run.assignment_id = run.extend;
        } else {
            run.assignment_id = (await client.query(
                `INSERT INTO booking_staff_assignments
                    (booking_id, staff_profile_id, shift_slot_id, assigned_on, assigned_by, daily_rate, service_start_date, service_end_date,
                     amount_allocated, status, notes, added_after_close)
                 VALUES ($1, $2, $3, NOW(), $4, $5, $6, $7, 0, 'COMPLETED', $8, true) RETURNING assignment_id`,
                [booking_id, run.staff_profile_id, run.slot?.shift_slot_id || null, user_id || null, run.rate, run.from, run.to, note]
            )).rows[0].assignment_id;
        }
    }

    // 2. The booking's own dates, and its shift patterns'.
    const { to } = preview.dates;
    if (to.first_day < ctx.firstDay) await client.query(`UPDATE bookings SET start_date = $2::date WHERE booking_id = $1`, [booking_id, to.first_day]);
    if (to.last_day > ctx.endAnchor) {
        // The time of day the booking ended at is kept.
        await client.query(
            `UPDATE bookings SET actual_end_time = COALESCE(actual_end_time, $3::date) + ($2::int * interval '1 day') WHERE booking_id = $1`,
            [booking_id, diff(ctx.endAnchor, to.last_day), ctx.endAnchor]
        );
    }
    for (const u of preview.days.filter((x) => x.slot)) {
        await client.query(
            `UPDATE booking_shift_patterns SET effective_from_date = LEAST(effective_from_date, $2::date),
                    effective_to_date = CASE WHEN effective_to_date IS NOT NULL THEN GREATEST(effective_to_date, $2::date) END
             WHERE pattern_id = $1`,
            [u.slot.pattern_id, u.service_date]
        );
    }

    // 3. The empty days in between, as pauses that are already over.
    for (const p of ctx.pausePlan.update) {
        await client.query(
            `UPDATE booking_pauses SET paused_date = $2::date, resumed_date = $3::date, resume_date = CASE WHEN $3::date IS NULL THEN NULL ELSE resume_date END WHERE pause_id = $1`,
            [p.pause_id, p.paused_date, p.resumed_date]
        );
    }
    for (const g of ctx.pausePlan.insert) {
        await client.query(
            `INSERT INTO booking_pauses (booking_id, paused_date, reason, paused_by, paused_by_name, resumed_date, resumed_by, resumed_by_name, resumed_at)
             VALUES ($1, $2, $3, $4, $5, $6, $4, $5, NOW())`,
            [booking_id, shift(g.from, -1), `No care between ${g.from} and ${g.to} (days added after closing)`, user_id || null, deciderName, shift(g.to, 1)]
        );
    }

    // 4. Each day's pay and invoice.
    for (const u of preview.days) {
        for (const s of u.staff) {
            const run = runs.find((r) => r.staff_profile_id === s.staff_profile_id && (r.slot?.shift_slot_id || null) === u.shift_slot_id && r.from <= u.service_date && r.to >= u.service_date);
            await decidePay(client, {
                booking_id, assignment_id: run.assignment_id, service_date: u.service_date, shift_slot_id: u.shift_slot_id,
                pay: s.pay, amount: s.amount, times: s.times, note, deciderUserId: user_id, deciderName,
            });
        }
        await applyInvoiceDecision(client, {
            booking_id, service_date: u.service_date, approve: u.invoice, amount: u.invoice ? u.invoice_amount : undefined,
            shift_slot_id: u.shift_slot_id || undefined, deciderUserId: user_id, deciderName,
        });
    }

    // 5. Money the booking already held may have covered the new days, making the wallet draw above
    //    a surplus: give it back, then line the payments up with the days.
    const surplus = await releaseClosedBookingSurplus(client, booking_id);
    await reconcileBookingDays(client, booking_id);

    return {
        ...preview, surplus_released: surplus,
        assignments: runs.map((r) => ({ assignment_id: r.assignment_id, staff_profile_id: r.staff_profile_id, action: r.extend ? 'EXTEND' : 'CREATE', from: r.from, to: r.to, daily_rate: r.rate })),
    };
}

module.exports = { getAddDaysOptions, previewAddDays, applyAddDays, MAX_DAYS };
