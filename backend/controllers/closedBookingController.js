// controllers/closedBookingController.js
// Undecided days (closing checklist, Missed days page), adding days to a closed booking, reopening
// one, and undoing a revoked day. The rules live in the services; this file checks permissions,
// runs the transaction and writes the activity log.

const db = require('../config/db');
const { logActivity } = require('../utils/activityLogger');
const { userHasPermission } = require('../middleware/authMiddleware');
const { getBusinessDate, toDateStr } = require('../services/scheduledActions');
const { getDeciderName } = require('./dailyAttendanceController')._internal;
const { httpError } = require('../services/closedBookings');
const undecided = require('../services/undecidedDays');
const { maybeAutoCompleteVisitingBooking } = require('../services/visitingBookings');
const addDaysService = require('../services/closedBookingDays');
const { previewReopen, applyReopen } = require('../services/bookingReopen');
const { undoRevokedDay } = require('../services/undoRevoke');

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const cleanRole = (role) => String(Array.isArray(role) ? role[0] : role).replace(/\{|\}/g, '').split(',')[0].trim();

// Runs `work` in a transaction. Errors with a statusCode are messages for the admin.
const handle = (label, work, { write = true } = {}) => async (req, res) => {
    const client = await db.pool.connect();
    try {
        for (const id of [req.params.booking_id, req.body?.staff_profile_id, req.body?.shift_slot_id]) {
            if (id && !UUID.test(id)) throw httpError(400, 'Invalid ID');
        }
        await client.query('BEGIN');
        const { body, log } = await work(client, req);
        await client.query(write ? 'COMMIT' : 'ROLLBACK');
        if (log) {
            logActivity({ actorUserId: req.user?.user_id, actorRole: cleanRole(req.user?.role), entityType: 'BOOKING', entityId: String(req.params.booking_id), ...log })
                .catch((e) => console.error(`Activity log failed (${label}):`, e.message));
        }
        res.status(200).json({ status: 'success', ...body });
    } catch (error) {
        await client.query('ROLLBACK').catch(() => {});
        if (error.statusCode) return res.status(error.statusCode).json({ status: 'error', message: error.message });
        console.error(`${label} error:`, error);
        res.status(500).json({ status: 'error', message: `Failed to ${label}` });
    } finally {
        client.release();
    }
};

const requireAll = async (req, keys) => {
    for (const [needed, key, what] of keys) {
        if (needed && !(await userHasPermission(req.user, key))) throw httpError(403, `You don't have permission to ${what}.`);
    }
};

const yesterdayOf = (iso) => new Date(Date.parse(`${iso}T00:00:00Z`) - 86400000).toISOString().slice(0, 10);

/** GET /api/bookings/missed-days — past service days on every booking without a pay or invoice decision. */
exports.listMissedDays = handle('load the missed days', async (client, req) => {
    const through = yesterdayOf(await getBusinessDate(client));
    let days = await undecided.findUndecidedDays(client, { through });
    // Coordinators only see bookings they may act on (same rule as requireOwnCoordinatorRecord).
    if (!(await userHasPermission(req.user, 'COORDINATOR_VIEW_ALL_RECORDS'))) {
        const own = (await client.query('SELECT id FROM internal_staff WHERE user_id = $1', [req.user.user_id])).rows[0]?.id;
        if (own) days = days.filter((d) => !d.coordinator_staff_id || d.coordinator_staff_id === own);
    }
    const summary = {
        days: days.length, through,
        pay: days.reduce((n, d) => n + d.pays.length, 0),
        invoice: days.filter((d) => d.invoice_missing).length,
        bookings: new Set(days.map((d) => d.booking_id)).size,
    };
    return { body: { data: { summary, days: req.query.summary === 'true' ? undefined : days } } };
}, { write: false });

/** GET /api/bookings/:booking_id/undecided-days?through=YYYY-MM-DD — the closing checklist. */
exports.getUndecidedDays = handle('check the days', async (client, req) => {
    const today = await getBusinessDate(client);
    const asked = toDateStr(req.query.through) || today;
    const through = asked > today ? today : asked;
    const days = await undecided.findUndecidedDays(client, { booking_id: req.params.booking_id, through, closing: true });
    return { body: { data: { through, days } } };
}, { write: false });

/** POST /api/bookings/:booking_id/decide-days — body: { decisions: [...], note? }. See undecidedDays.decideDays. */
exports.decideDays = handle('save the day decisions', async (client, req) => {
    const { booking_id } = req.params;
    const decisions = Array.isArray(req.body?.decisions) ? req.body.decisions : [];
    await requireAll(req, [
        [decisions.some((d) => typeof d?.pay === 'boolean'), 'ATTENDANCE_CONFIRM_SALARY', 'decide staff pay'],
        [decisions.some((d) => typeof d?.invoice === 'boolean'), 'BOOKING_CONFIRM_DAILY_INVOICE', 'decide client invoices'],
    ]);
    if (!decisions.some((d) => typeof d?.pay === 'boolean' || typeof d?.invoice === 'boolean')) throw httpError(400, 'Choose at least one day to decide');
    const result = await undecided.decideDays(client, {
        booking_id, decisions, note: req.body?.note || null, deciderUserId: req.user?.user_id,
        deciderName: await getDeciderName(req.user?.user_id), businessDate: await getBusinessDate(client),
    });
    await maybeAutoCompleteVisitingBooking(client, booking_id);
    return { body: { data: result }, log: { actionType: 'UNDECIDED_DAYS_DECIDED', details: { booking_id, ...result } } };
});

/** GET /api/bookings/:booking_id/closed-days/options */
exports.getAddDaysOptions = handle('load the booking', async (client, req) => (
    { body: { data: await addDaysService.getAddDaysOptions(client, req.params.booking_id) } }
), { write: false });

/** POST /api/bookings/:booking_id/closed-days/preview — body: { days }, see closedBookingDays. Writes nothing. */
exports.previewAddDays = handle('check these days', async (client, req) => (
    { body: { data: await addDaysService.previewAddDays(client, { booking_id: req.params.booking_id, days: req.body?.days }) } }
), { write: false });

/** POST /api/bookings/:booking_id/closed-days — body: { days, reason, expected }. */
exports.addDays = handle('add the days', async (client, req) => {
    const days = Array.isArray(req.body?.days) ? req.body.days : [];
    await requireAll(req, [
        [days.some((d) => Array.isArray(d?.staff) && d.staff.some((s) => s?.pay === true)), 'ATTENDANCE_CONFIRM_SALARY', 'pay staff'],
        [days.some((d) => d?.invoice === true), 'BOOKING_CONFIRM_DAILY_INVOICE', 'invoice clients'],
    ]);
    const r = await addDaysService.applyAddDays(client, {
        booking_id: req.params.booking_id, days, reason: req.body?.reason, expected: req.body?.expected,
        user_id: req.user?.user_id, deciderName: await getDeciderName(req.user?.user_id),
    });
    const dates = [...new Set(r.days.map((d) => d.service_date))];
    const n = dates.length;
    return {
        body: { message: `${n} day${n === 1 ? '' : 's'} added to ${r.booking.booking_code}. The booking is still closed.`, data: r },
        log: {
            actionType: 'CLOSED_BOOKING_DAYS_ADDED',
            details: {
                booking_id: req.params.booking_id, booking_code: r.booking.booking_code,
                staff_name: [...new Set(r.days.flatMap((d) => d.staff.map((s) => `${s.full_name} (${s.staff_code})`)))].join(', '),
                dates_added: dates, days: r.days.map(({ slot, ...d }) => ({ ...d, shift: slot?.label || slot?.shift_number || null })),
                gaps: r.gaps, totals: r.totals, dates: r.dates, assignments: r.assignments, reason: String(req.body.reason).trim(),
            },
        },
    };
});

/** GET /api/bookings/:booking_id/reopen/preview */
exports.previewReopen = handle('check the booking', async (client, req) => (
    { body: { data: await previewReopen(client, { booking_id: req.params.booking_id }) } }
), { write: false });

/** POST /api/bookings/:booking_id/reopen — body: { reason, expected_status? }. */
exports.reopenBooking = handle('reopen the booking', async (client, req) => {
    const r = await applyReopen(client, {
        booking_id: req.params.booking_id, reason: req.body?.reason, expected_status: req.body?.expected_status || null,
        user_id: req.user?.user_id, userName: await getDeciderName(req.user?.user_id),
    });
    return {
        body: { message: `${r.booking.booking_code} is open again and paused from ${r.paused_from}. Resume it to put staff back on.`, data: r },
        log: {
            actionType: 'BOOKING_REOPENED',
            details: {
                booking_id: req.params.booking_id, booking_code: r.booking.booking_code, was_status: r.booking.status, was_end_time: r.actual_end_time,
                paused_from: r.paused_from, settlements_kept: r.settlements, reason: String(req.body.reason).trim(),
            },
        },
    };
});

/** POST /api/bookings/:booking_id/attendance/undo-revoke — body: { service_date, shift_slot_id?, part: PAY|INVOICE|BOTH, reason }. */
exports.undoRevoke = handle('undo the revoke', async (client, req) => {
    const { service_date, shift_slot_id, part, reason } = req.body || {};
    const r = await undoRevokedDay(client, {
        booking_id: req.params.booking_id, service_date, shift_slot_id: shift_slot_id || null, part: part || 'BOTH', reason,
        user_id: req.user?.user_id, deciderName: await getDeciderName(req.user?.user_id),
    });
    return {
        body: { message: `The revoke on ${service_date} was undone.`, data: r },
        log: { actionType: 'DAY_REVOKE_UNDONE', details: { booking_id: req.params.booking_id, ...r, reason: String(reason).trim() } },
    };
});
