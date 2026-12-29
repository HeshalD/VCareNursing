// services/undecidedDays.js
//
// Service days that have no staff-pay decision or no client-invoice decision yet. Used by the
// closing checklist (one booking) and the Missed days page (every booking), so both always agree.
//
// A day counts as decided once its row is anything other than PENDING (paid, skipped, revoked, ...).
// Left out on purpose:
//   - a live-in booking's off days (repeat_days) and days it was paused (no assignment covers them);
//   - the FIRST day's pay of a live-in assignment that is still running: it is settled together with
//     the last day when the staff member logs out (see settleBoundaryPay);
//   - days before this system started keeping daily records.

const { httpError } = require('./closedBookings');

// Bookings imported from the old system have earlier start dates, but no daily records before this.
const RECORDS_START = '2026-11-01';

const DAYS_SQL = `
  WITH spans AS (
    SELECT a.assignment_id, a.booking_id, a.staff_profile_id, a.shift_slot_id, a.daily_rate, a.status AS assignment_status,
           a.service_start_date, a.service_end_date, b.booking_code, b.status AS booking_status, b.service_model,
           b.client_id, b.daily_rate AS client_rate, b.shift_rate, b.coordinator_staff_id,
           CASE WHEN a.shift_slot_id IS NOT NULL THEN s.repeat_days ELSE b.repeat_days END AS repeat_days,
           s.shift_number, s.label AS shift_label
    FROM booking_staff_assignments a
    JOIN bookings b ON b.booking_id = a.booking_id
    LEFT JOIN booking_shift_slots s ON s.shift_slot_id = a.shift_slot_id
    WHERE a.status IN ('ACTIVE', 'COMPLETED') AND a.reschedule_id IS NULL AND a.service_start_date IS NOT NULL
      AND b.status NOT IN ('CANCELLED', 'PENDING')
      AND ($1::uuid IS NULL OR a.booking_id = $1::uuid)
  ), natural_days AS (
    SELECT sp.*, NULL::uuid AS reschedule_id, g::date AS d
    FROM spans sp
    CROSS JOIN LATERAL generate_series(
      GREATEST(sp.service_start_date, $3::date),
      LEAST(COALESCE(CASE WHEN sp.service_model = 'VISITING' THEN sp.service_start_date END, sp.service_end_date, $2::date), $2::date),
      interval '1 day') g
    WHERE (sp.repeat_days IS NULL OR EXTRACT(DOW FROM g)::int = ANY(sp.repeat_days))
      AND NOT EXISTS (
        SELECT 1 FROM shift_reschedules r
        WHERE r.booking_id = sp.booking_id AND r.shift_slot_id = sp.shift_slot_id AND r.original_date = g::date AND r.status = 'ACTIVE')
  ), makeup_days AS (
    SELECT sp.*, r.reschedule_id, r.new_date AS d
    FROM shift_reschedules r
    JOIN LATERAL (
      SELECT x.* FROM spans x
      WHERE x.booking_id = r.booking_id AND x.shift_slot_id = r.shift_slot_id
      ORDER BY (r.new_date BETWEEN x.service_start_date AND COALESCE(x.service_end_date, r.new_date)) DESC, x.service_start_date DESC
      LIMIT 1
    ) sp ON true
    WHERE r.status = 'ACTIVE' AND r.new_date BETWEEN $3::date AND $2::date
  ), days AS (
    SELECT * FROM natural_days UNION ALL SELECT * FROM makeup_days
  ), paid AS MATERIALIZED (
    -- Decided records, looked up by joins: a correlated check per day took close to a minute.
    SELECT DISTINCT assignment_id, service_date, reschedule_id FROM staff_daily_attendance
    WHERE salary_status <> 'PENDING' AND ($1::uuid IS NULL OR booking_id = $1::uuid)
  ), billed AS MATERIALIZED (
    SELECT DISTINCT booking_id, service_date, shift_slot_id, reschedule_id FROM booking_daily_invoices
    WHERE status <> 'PENDING' AND NOT COALESCE(is_additional, false) AND ($1::uuid IS NULL OR booking_id = $1::uuid)
  ), billed_days AS MATERIALIZED (
    SELECT DISTINCT booking_id, service_date FROM billed WHERE reschedule_id IS NULL
  ), checked AS (
    SELECT days.*,
      COALESCE(mk.assignment_id, days.assignment_id) AS pay_assignment_id,
      COALESCE(mk.staff_profile_id, days.staff_profile_id) AS pay_staff_id,
      COALESCE(mk.daily_rate, days.daily_rate) AS pay_rate,
      CASE WHEN days.reschedule_id IS NOT NULL THEN pm.reschedule_id IS NULL ELSE pd.assignment_id IS NULL END AS pay_missing,
      CASE WHEN days.reschedule_id IS NOT NULL THEN bm.reschedule_id IS NULL
           WHEN days.shift_slot_id IS NOT NULL THEN bs.booking_id IS NULL
           ELSE bd.booking_id IS NULL END AS invoice_missing,
      (days.shift_slot_id IS NULL AND days.service_model = 'LIVE_IN' AND days.assignment_status = 'ACTIVE'
        AND days.d = days.service_start_date) AS first_day_open
    FROM days
    LEFT JOIN paid pd ON pd.assignment_id = days.assignment_id AND pd.service_date = days.d AND pd.reschedule_id IS NULL
    LEFT JOIN paid pm ON pm.reschedule_id = days.reschedule_id
    LEFT JOIN billed bs ON bs.shift_slot_id = days.shift_slot_id AND bs.service_date = days.d AND bs.reschedule_id IS NULL
    LEFT JOIN billed bm ON bm.reschedule_id = days.reschedule_id
    LEFT JOIN billed_days bd ON bd.booking_id = days.booking_id AND bd.service_date = days.d
    LEFT JOIN shift_reschedules rr ON rr.reschedule_id = days.reschedule_id
    LEFT JOIN booking_staff_assignments mk ON mk.assignment_id = rr.assignment_id
  )
  SELECT c.booking_id, c.booking_code, c.booking_status, c.service_model, c.client_id, c.coordinator_staff_id,
         NULLIF(CONCAT_WS(' ', NULLIF(cp.honorific, ''), cp.full_name), '') AS client_name,
         c.d::text AS service_date, c.shift_slot_id, c.shift_number, c.shift_label, c.reschedule_id,
         c.pay_assignment_id AS assignment_id, c.assignment_status, sp.full_name AS staff_name, sp.staff_code,
         c.pay_rate, c.client_rate, c.shift_rate, c.pay_missing, c.invoice_missing, c.first_day_open
  FROM checked c
  JOIN staff_profiles sp ON sp.staff_profile_id = c.pay_staff_id
  LEFT JOIN client_profiles cp ON cp.client_profile_id = c.client_id
  WHERE c.pay_missing OR c.invoice_missing
  ORDER BY c.d DESC, c.booking_code, c.shift_number NULLS FIRST, sp.full_name`;

/**
 * One entry per booking day (per shift, for shift-based), newest first:
 *   { booking..., service_date, shift..., invoice_missing, invoice_amount, pays: [{ assignment_id, staff..., amount }] }
 * `through` is the last day looked at (inclusive).
 * `closing`: the booking is about to be closed on `through`, so its last day's pay is left out too —
 * the admin is asked for that one, with the in/out times, straight after closing.
 */
async function findUndecidedDays(queryable, { booking_id = null, through, closing = false }) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(through || ''))) throw httpError(400, 'A valid last day (YYYY-MM-DD) is required');
    const { rows } = await queryable.query(DAYS_SQL, [booking_id, through, RECORDS_START]);
    const byKey = new Map();
    for (const r of rows) {
        const endsNow = closing && !r.shift_slot_id && r.service_model === 'LIVE_IN'
            && r.assignment_status === 'ACTIVE' && r.service_date === through;
        const payMissing = r.pay_missing && !r.first_day_open && !endsNow;
        if (!payMissing && !r.invoice_missing) continue;

        const key = [r.booking_id, r.service_date, r.shift_slot_id, r.reschedule_id].join('|');
        if (!byKey.has(key)) {
            byKey.set(key, {
                key,
                booking_id: r.booking_id, booking_code: r.booking_code, booking_status: r.booking_status,
                service_model: r.service_model, client_id: r.client_id, client_name: r.client_name,
                coordinator_staff_id: r.coordinator_staff_id, service_date: r.service_date,
                shift_slot_id: r.shift_slot_id, shift_number: r.shift_number, shift_label: r.shift_label,
                reschedule_id: r.reschedule_id,
                invoice_missing: r.invoice_missing,
                invoice_amount: Number((r.shift_slot_id ? r.shift_rate : r.client_rate) || 0),
                pays: [],
            });
        }
        const day = byKey.get(key);
        if (r.invoice_missing) day.invoice_missing = true;
        if (payMissing) {
            day.pays.push({
                assignment_id: r.assignment_id, staff_name: r.staff_name, staff_code: r.staff_code,
                amount: Number(r.pay_rate || 0),
            });
        }
    }
    return [...byKey.values()];
}

/**
 * Pays or skips one staff day, on the caller's transaction. Creates the attendance row when the day
 * never got one, then decides it through the ordinary applySalaryDecision.
 */
async function decidePay(client, { booking_id, assignment_id, service_date, shift_slot_id = null, reschedule_id = null, pay, amount, times = null, note, deciderUserId, deciderName }) {
    // Lazy: dailyAttendanceController requires services that would make this a cycle at load time.
    const { applySalaryDecision } = require('../controllers/dailyAttendanceController')._internal;

    const asgRes = await client.query(
        `SELECT staff_profile_id, shift_slot_id, service_start_date::text AS s, service_end_date::text AS e, status
         FROM booking_staff_assignments WHERE assignment_id = $1 AND booking_id = $2`,
        [assignment_id, booking_id]
    );
    const asg = asgRes.rows[0];
    if (!asg) throw httpError(404, 'Staff assignment not found on this booking');
    if (!reschedule_id && (service_date < asg.s || (asg.e && service_date > asg.e))) {
        throw httpError(400, `The staff member was not assigned on ${service_date}.`);
    }
    if (String(asg.shift_slot_id || '') !== String(shift_slot_id || '')) throw httpError(400, 'That staff member is not on this shift.');

    const find = () => (reschedule_id
        ? client.query(`SELECT attendance_id, salary_status FROM staff_daily_attendance WHERE reschedule_id = $1 FOR UPDATE`, [reschedule_id])
        : client.query(
            `SELECT attendance_id, salary_status FROM staff_daily_attendance
             WHERE assignment_id = $1 AND service_date = $2 AND shift_slot_id IS NOT DISTINCT FROM $3 AND reschedule_id IS NULL FOR UPDATE`,
            [assignment_id, service_date, shift_slot_id]));
    let row = (await find()).rows[0];
    if (!row) {
        await client.query(
            `INSERT INTO staff_daily_attendance (booking_id, assignment_id, staff_profile_id, service_date, entry_mode, attendance_status, shift_slot_id, reschedule_id)
             VALUES ($1, $2, $3, $4, 'MANUAL', 'PRESENT', $5, $6) ON CONFLICT DO NOTHING`,
            [booking_id, assignment_id, asg.staff_profile_id, service_date, shift_slot_id, reschedule_id]
        );
        row = (await find()).rows[0];
    }
    // times: { in_time, out_time, hours } — recorded before deciding, because a decided day is locked.
    if (times) {
        await client.query(
            `UPDATE staff_daily_attendance SET in_time = $2::timestamptz, out_time = $3::timestamptz, hours_served = $4 WHERE attendance_id = $1`,
            [row.attendance_id, times.in_time, times.out_time, times.hours]
        );
    }
    const { salaryAmount } = await applySalaryDecision(client, {
        attendance_id: row.attendance_id, approve: pay, amount: pay ? amount : undefined, deciderUserId, deciderName,
    });
    if (note) {
        await client.query(
            `UPDATE staff_daily_attendance SET notes = CONCAT_WS(' | ', NULLIF(notes, ''), $2::text) WHERE attendance_id = $1`,
            [row.attendance_id, note]
        );
    }
    return { attendance_id: row.attendance_id, amount: salaryAmount };
}

/**
 * Applies a list of day decisions for ONE booking on the caller's transaction (booking locked).
 * decisions: [{ service_date, shift_slot_id?, reschedule_id?, assignment_id?, pay?: bool, amount?, invoice?: bool, invoice_amount? }]
 * `pay` needs assignment_id. Only past days and today can be decided.
 */
async function decideDays(client, { booking_id, decisions, note = null, deciderUserId, deciderName, businessDate }) {
    const { applyInvoiceDecision } = require('../controllers/bookingController')._internal;
    if (!Array.isArray(decisions) || decisions.length === 0) throw httpError(400, 'Choose at least one day to decide');
    if (decisions.length > 400) throw httpError(400, 'Too many days at once');

    const booking = (await client.query(`SELECT booking_id, status FROM bookings WHERE booking_id = $1 FOR UPDATE`, [booking_id])).rows[0];
    if (!booking) throw httpError(404, 'Booking not found');
    if (booking.status === 'CANCELLED') throw httpError(409, 'This booking was cancelled, so its days cannot be paid or invoiced.');

    const result = { paid: [], pay_skipped: [], invoiced: [], invoice_skipped: [] };
    // Oldest first, so wallet money pays the oldest day first.
    const sorted = [...decisions].sort((a, b) => String(a?.service_date).localeCompare(String(b?.service_date)));
    for (const d of sorted) {
        const service_date = String(d?.service_date || '').slice(0, 10);
        if (!/^\d{4}-\d{2}-\d{2}$/.test(service_date)) throw httpError(400, 'Each day needs a date (YYYY-MM-DD)');
        if (service_date > businessDate) throw httpError(400, `${service_date} has not happened yet.`);

        if (typeof d.pay === 'boolean') {
            if (!d.assignment_id) throw httpError(400, 'Choose which staff member to pay');
            const r = await decidePay(client, {
                booking_id, assignment_id: d.assignment_id, service_date, shift_slot_id: d.shift_slot_id || null,
                reschedule_id: d.reschedule_id || null, pay: d.pay, amount: d.amount, note, deciderUserId, deciderName,
            });
            (d.pay ? result.paid : result.pay_skipped).push({ service_date, assignment_id: d.assignment_id, amount: r.amount });
        }
        if (typeof d.invoice === 'boolean') {
            const r = await applyInvoiceDecision(client, {
                booking_id, service_date, approve: d.invoice, amount: d.invoice ? d.invoice_amount : undefined,
                shift_slot_id: d.shift_slot_id || undefined, reschedule_id: d.reschedule_id || undefined,
                deciderUserId, deciderName,
            });
            (d.invoice ? result.invoiced : result.invoice_skipped).push({ service_date, amount: r.finalAmount });
        }
    }
    return result;
}

/**
 * For closing a booking: null when nothing is left undecided up to the closing date (or the admin
 * confirmed closing anyway), otherwise the 409 body that makes the screen ask.
 */
async function undecidedDaysResponse(client, { booking_id, through, confirmed }) {
    const days = await findUndecidedDays(client, { booking_id, through, closing: true });
    if (!days.length || confirmed) return { days, body: null };
    return {
        days,
        body: {
            status: 'error', code: 'UNDECIDED_DAYS',
            message: `${days.length} day${days.length === 1 ? ' has' : 's have'} no staff pay or invoice decision yet. Decide them first, or confirm that you want to close anyway.`,
            days,
        },
    };
}

module.exports = { undecidedDaysResponse, findUndecidedDays, decideDays, decidePay, RECORDS_START };
