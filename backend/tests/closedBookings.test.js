// Closed bookings: staff can't be assigned, closing asks about undecided days, days can be added
// (live-in and shift-based), a booking can be reopened, a revoked day can be put back.
//   node --test tests/closedBookings.test.js
// LOCAL development database only. Every test is rolled back.

const test = require('node:test');
const assert = require('node:assert/strict');
const t = require('./fixtures/bookingWorld');
const { one, all, world, call, owes, wallet, earned, booking } = t;
const assign = require('../controllers/staffAssignmentController');
const shifts = require('../controllers/shiftPatternController');
const bookings = require('../controllers/bookingController');
const attendance = require('../controllers/dailyAttendanceController');
const closed = require('../controllers/closedBookingController');

test.beforeEach(t.start);
test.afterEach(t.stop);
test.after(t.end);

// One entry per day (or shift): { service_date, shift_slot_id, invoice, invoice_amount, staff: [...] }.
const unit = (service_date, who, { pay = true, amount = 2500, invoice = true, invoice_amount = 4000, slot = null, ...times } = {}) => (
  { service_date, shift_slot_id: slot, invoice, invoice_amount, staff: [].concat(who).map((id) => ({ staff_profile_id: id, pay, amount, ...times })) });
const unitsOf = (list, who, over) => list.map((d) => unit(d, who, over));
const statusOf = async (w) => (await booking(w)).status;
const add = async (w, days) => {
  const preview = await call(closed.previewAddDays, w, { body: { days } });
  assert.equal(preview.code, 200, JSON.stringify(preview.body));
  const p = preview.body.data;
  const expected = p.totals && { ...p.dates.from, staff_pay: p.totals.staff_pay, invoiced: p.totals.invoiced };
  const body = { days, expected, reason: 'Care continued' };
  return { preview: p, body, result: await call(closed.addDays, w, { body }) };
};
const pausesOf = (w) => all(`SELECT paused_date::text AS a, resumed_date::text AS b, resumed_at IS NOT NULL AS done FROM booking_pauses WHERE booking_id = $1 ORDER BY 1, 2`, [w.booking_id]);
const staffOn = (w) => all(`SELECT staff_profile_id AS id, service_start_date::text AS s, service_end_date::text AS e FROM booking_staff_assignments WHERE booking_id = $1 ORDER BY 2, 3`, [w.booking_id]);

// ── 1. staff assignment ─────────────────────────────────────────────────────
test('staff cannot be assigned to a closed booking', async () => {
  for (const status of ['COMPLETED', 'TERMINATED', 'CANCELLED']) {
    const w = await world({ status });
    const r = await call(assign.assignStaffToBooking, w, { body: { staff_profile_id: w.nurse2, service_start_date: '2026-12-10', daily_rate: 2500 } });
    assert.equal(r.code, 409, JSON.stringify(r.body));
    assert.equal(await statusOf(w), status);
    assert.equal((await all(`SELECT 1 FROM booking_staff_assignments WHERE booking_id = $1`, [w.booking_id])).length, 1);
  }
});
test('staff can still be assigned to pending, active and overdue bookings', async () => {
  for (const status of ['PENDING', 'ACTIVE', 'OVERDUE']) {
    const w = await world({ status });
    const r = await call(assign.assignStaffToBooking, w, { body: { staff_profile_id: w.nurse2, service_start_date: '2026-12-10', daily_rate: 2500, repeat_days: [1, 2, 3] } });
    assert.ok(r.code < 300, JSON.stringify(r.body));
    const b = await booking(w);
    assert.equal(b.status, 'ACTIVE');
    assert.equal(b.assigned_staff_id, w.nurse2);
    assert.deepEqual(b.repeat_days.map(Number), [1, 2, 3]);
  }
});
test('shift endpoints refuse a closed booking and work on an open one', async () => {
  const pattern = { shift_count: 1, slots: [{ shift_number: 1, start_time: '08:00', duration_hours: 8 }] };
  const w = await world({ model: 'SHIFT_BASED' });
  const slot = { params: { shift_slot_id: w.slots[1] } };
  assert.equal((await call(shifts.assignStaffToSlot, w, { ...slot, body: { staff_profile_id: w.nurse2, service_start_date: '2026-12-03', daily_rate: 2000 } })).code, 409);
  assert.equal((await call(shifts.reassignSlotStaff, w, { ...slot, body: { new_staff_id: w.nurse2, effective_date: '2026-12-03' } })).code, 409);
  assert.equal((await call(shifts.createOrChangeShiftPattern, w, { body: pattern })).code, 409);
  const o = await world({ model: 'SHIFT_BASED', status: 'ACTIVE', end: null });
  const ok = await call(shifts.assignStaffToSlot, o, { params: { shift_slot_id: o.slots[1] }, body: { staff_profile_id: o.nurse2, service_start_date: '2026-12-03', daily_rate: 2000 } });
  assert.equal(ok.code, 201, JSON.stringify(ok.body));
  assert.equal((await call(shifts.createOrChangeShiftPattern, o, { body: pattern })).code, 201);
});

// ── 2. closing checklist and missed days ─────────────────────────────────────
test('closing asks about undecided days, and can go ahead once confirmed', async () => {
  const w = await world({ status: 'ACTIVE', end: null });
  const body = { actual_end_time: '2026-12-05T14:00:00+05:30', settlement_action: 'NO_REFUND' };
  const asked = await call(bookings.completeBooking, w, { body });
  assert.equal(asked.code, 409);
  assert.equal(asked.body.code, 'UNDECIDED_DAYS');
  // First and last day's pay is asked for right after closing, so only their invoices are listed.
  assert.deepEqual(asked.body.days.map((d) => [d.service_date, d.pays.length, d.invoice_missing]).reverse(),
    [['2026-12-01', 0, true], ['2026-12-02', 1, true], ['2026-12-03', 1, true], ['2026-12-04', 1, true], ['2026-12-05', 0, true]]);
  assert.equal(await statusOf(w), 'ACTIVE');
  const done = await call(bookings.completeBooking, w, { body: { ...body, confirm_undecided_days: true } });
  assert.equal(done.code, 200, JSON.stringify(done.body));
  assert.equal(await statusOf(w), 'COMPLETED');
  assert.equal(t.logged.find((l) => l.actionType === 'BOOKING_COMPLETED').details.closed_with_undecided_days.length, 5);
});
test('days decided from the checklist let the booking close without a question', async () => {
  const w = await world({ status: 'ACTIVE', end: null, wallet: 8000 });
  const list = (await call(closed.getUndecidedDays, w, { query: { through: '2026-12-05' } })).body.data.days;
  const decisions = list.map((d) => ({ service_date: d.service_date, invoice: true, invoice_amount: 4000, ...(d.pays[0] ? { assignment_id: d.pays[0].assignment_id, pay: d.service_date !== '2026-12-03', amount: 2500 } : {}) }));
  const r = await call(closed.decideDays, w, { body: { decisions } });
  assert.equal(r.code, 200, JSON.stringify(r.body));
  assert.equal(await earned(w.nurse), 5000);
  assert.equal(await owes(w.booking_id), 12000);
  assert.equal(await wallet(w), 0);
  const again = await call(closed.decideDays, w, { body: { decisions } });
  assert.equal(again.code, 409);
  assert.equal(await earned(w.nurse), 5000);
  const done = await call(bookings.completeBooking, w, { body: { actual_end_time: '2026-12-05T14:00:00+05:30' } });
  assert.equal(done.code, 200, JSON.stringify(done.body));
});
test('missed days leave out off days, future days, first-day pay of running assignments and decided days', async () => {
  const { findUndecidedDays } = require('../services/undecidedDays');
  const w = await world({ status: 'ACTIVE', end: null, repeat_days: [1, 2, 3, 4, 5] }); // 1 Dec 2026 is a Tuesday
  const list = await findUndecidedDays(t.getClient(), { booking_id: w.booking_id, through: '2026-12-08' });
  assert.deepEqual(list.map((d) => d.service_date).reverse(), ['2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04', '2026-12-07', '2026-12-08']);
  assert.equal(list.find((d) => d.service_date === '2026-12-01').pays.length, 0);
  const future = await call(closed.decideDays, w, { body: { decisions: [{ service_date: '2099-01-01', invoice: true }] } });
  assert.equal(future.code, 400);
  const s = await world({ model: 'SHIFT_BASED' });
  const sl = await findUndecidedDays(t.getClient(), { booking_id: s.booking_id, through: '2026-12-08' });
  assert.equal(sl.length, 5);
  const r = await call(closed.decideDays, s, { body: { decisions: sl.map((d) => ({ service_date: d.service_date, shift_slot_id: d.shift_slot_id, assignment_id: d.pays[0].assignment_id, pay: true, amount: 2000, invoice: true })) } });
  assert.equal(r.code, 200, JSON.stringify(r.body));
  assert.equal(await owes(s.booking_id), 15000);
  assert.equal((await findUndecidedDays(t.getClient(), { booking_id: s.booking_id, through: '2026-12-08' })).length, 0);
});

// ── 3. add days ──────────────────────────────────────────────────────────────
test('2 days after the end, same staff: assignment stretched, money recorded, still closed', async () => {
  const w = await world({ wallet: 5000 });
  const { preview, body, result } = await add(w, unitsOf(['2026-12-06', '2026-12-07'], w.nurse));
  assert.equal(result.code, 200, JSON.stringify(result.body));
  assert.deepEqual(preview.totals, { staff_pay: 5000, invoiced: 8000, wallet_covers: 5000, left_owing: 3000, kept: 3000 });
  assert.deepEqual(preview.gaps, []);
  const b = await booking(w);
  assert.equal(b.status, 'COMPLETED');
  assert.equal(b.actual_end_time, '2026-12-07 14:30:00');
  assert.equal(await earned(w.nurse), 5000);
  assert.equal(await owes(w.booking_id), 3000);
  assert.equal(await wallet(w), 0);
  const a = await all(`SELECT status, added_after_close, service_end_date::text AS e FROM booking_staff_assignments WHERE booking_id = $1`, [w.booking_id]);
  assert.deepEqual(a, [{ status: 'COMPLETED', added_after_close: false, e: '2026-12-07' }]);
  assert.equal((await one(`SELECT current_status FROM staff_profiles WHERE staff_profile_id = $1`, [w.nurse])).current_status, 'AVAILABLE');
  assert.equal(t.logged.filter((l) => l.actionType === 'CLOSED_BOOKING_DAYS_ADDED').length, 1);
  // The same request again changes nothing.
  assert.equal((await call(closed.addDays, w, { body })).code, 409);
  assert.equal(await earned(w.nurse), 5000);
  // The days can be paid out: they are ordinary unpaid PAID-salary days.
  const due = await all(`SELECT 1 FROM staff_daily_attendance WHERE booking_id = $1 AND salary_status = 'PAID' AND paid_out_at IS NULL`, [w.booking_id]);
  assert.equal(due.length, 2);
});
test('2 days before the start, different staff', async () => {
  const w = await world({ status: 'TERMINATED' });
  const { result } = await add(w, unitsOf(['2026-11-29', '2026-11-30'], w.nurse2));
  assert.equal(result.code, 200, JSON.stringify(result.body));
  const b = await booking(w);
  assert.equal(b.start_date, '2026-11-29');
  assert.equal(b.actual_end_time, '2026-12-05 14:30:00');
  assert.equal(b.status, 'TERMINATED');
  assert.equal(await earned(w.nurse2), 5000);
  const a = await one(`SELECT status, added_after_close FROM booking_staff_assignments WHERE booking_id = $1 AND staff_profile_id = $2`, [w.booking_id, w.nurse2]);
  assert.deepEqual(a, { status: 'COMPLETED', added_after_close: true });
});
test('a gap becomes a finished pause, with nothing recorded on it, after and before', async () => {
  const w = await world();
  const after = await add(w, unitsOf(['2026-12-20', '2026-12-21'], w.nurse));
  assert.equal(after.result.code, 200, JSON.stringify(after.result.body));
  assert.deepEqual(after.preview.gaps, [{ from: '2026-12-06', to: '2026-12-19', days: 14 }]);
  const before = await add(w, unitsOf(['2026-11-15'], w.nurse));
  assert.equal(before.result.code, 200, JSON.stringify(before.result.body));
  const p = await all(`SELECT paused_date::text AS a, resumed_date::text AS b, resumed_at IS NOT NULL AS done FROM booking_pauses WHERE booking_id = $1 ORDER BY 1`, [w.booking_id]);
  assert.deepEqual(p, [{ a: '2026-11-15', b: '2026-12-01', done: true }, { a: '2026-12-05', b: '2026-12-20', done: true }]);
  assert.equal((await all(`SELECT 1 FROM booking_daily_invoices WHERE booking_id = $1`, [w.booking_id])).length, 3);
  assert.equal((await all(`SELECT 1 FROM booking_staff_assignments WHERE booking_id = $1 AND added_after_close`, [w.booking_id])).length, 2);
  // Another run straight after the added one stretches the added assignment.
  const more = await add(w, unitsOf(['2026-12-22'], w.nurse));
  assert.equal(more.result.code, 200, JSON.stringify(more.result.body));
  assert.deepEqual(more.preview.gaps, []);
  assert.equal((await booking(w)).actual_end_time, '2026-12-22 14:30:00');
  assert.equal(await owes(w.booking_id), 16000);
});
test('pay only, invoice only and a skipped day', async () => {
  const w = await world({ wallet: 20000 });
  const { result } = await add(w, [unit('2026-12-06', w.nurse, { amount: 1000, invoice: false }), unit('2026-12-07', w.nurse, { pay: false, invoice: false }), unit('2026-12-08', w.nurse, { pay: false, invoice_amount: 3500 })]);
  assert.equal(result.code, 200, JSON.stringify(result.body));
  assert.equal(await earned(w.nurse), 1000);
  assert.equal(await wallet(w), 16500);
  assert.equal(await owes(w.booking_id), 0);
  assert.deepEqual((await all(`SELECT salary_status AS s FROM staff_daily_attendance WHERE booking_id = $1 ORDER BY service_date`, [w.booking_id])).map((r) => r.s), ['PAID', 'SKIPPED', 'SKIPPED']);
  assert.deepEqual((await all(`SELECT status AS s FROM booking_daily_invoices WHERE booking_id = $1 ORDER BY service_date`, [w.booking_id])).map((r) => r.s), ['SKIPPED', 'SKIPPED', 'INVOICED']);
});
test('what blocks adding days', async () => {
  const w = await world();
  const check = async (days, words) => {
    const r = await call(closed.previewAddDays, w, { body: { days } });
    const text = r.code === 200 ? [...r.body.data.blocks, ...r.body.data.issues.map((i) => i.message)].join(' ') : r.body.message;
    assert.match(text, words);
    if (r.code === 200) assert.equal(r.body.data.ok, false);
    assert.notEqual((await call(closed.addDays, w, { body: { days, reason: 'r' } })).code, 200);
  };
  const on = (d, over) => [unit(d, w.nurse, over)];
  await check([], /at least one day/);
  await check([...on('2026-12-05'), ...on('2026-12-06')], /already on the booking/);
  await check(on('2099-01-01'), /haven't happened/);
  await check(unitsOf(Array.from({ length: 32 }, (_, i) => new Date(Date.UTC(2026, 9, 1 + i)).toISOString().slice(0, 10)), w.nurse), /At most 31/);
  await check(on('2026-12-06', { pay: false, invoice: false }), /nothing to add/);
  await check(on('2026-12-06', { amount: '' }), /Enter the pay amount/);
  await check(on('2026-12-06', { invoice_amount: 0 }), /Enter the invoice amount/);
  await check(on('2026-12-06', { in_time: '18:00', out_time: '09:00' }), /out time is before/);
  await check(on('2026-12-06', { in_time: '9am' }), /must look like/);
  await check([unit('2026-12-06', [])], /Choose a staff member/);
  await check([unit('2026-12-06', [w.nurse, w.nurse])], /on this day twice/);
  await check([...on('2026-12-06'), ...on('2026-12-06')], /sent twice/);
  // On another, already finished booking during those days.
  const o = await one(`INSERT INTO bookings (client_id, patient_id, service_type, status, service_model, start_date, daily_rate) VALUES ($1, $2, 'NURSE', 'COMPLETED', 'LIVE_IN', '2026-12-06', 1) RETURNING booking_id, booking_code`, [w.client_id, w.patient_id]);
  await t.getClient().query(`INSERT INTO booking_staff_assignments (booking_id, staff_profile_id, daily_rate, service_start_date, service_end_date, status) VALUES ($1, $2, 1, '2026-12-06', '2026-12-12', 'COMPLETED')`, [o.booking_id, w.nurse]);
  await check(unitsOf(['2026-12-08', '2026-12-09'], w.nurse), new RegExp(o.booking_code));
  const touching = (await call(closed.previewAddDays, w, { body: { days: unitsOf(['2026-12-12', '2026-12-13'], w.nurse) } })).body.data;
  assert.equal(touching.ok, true, JSON.stringify(touching.issues));
  assert.match(touching.notices.join(' '), /also on/);
  // On leave on one of the days only: the problem points at that day.
  await t.getClient().query(`INSERT INTO staff_leave_requests (staff_profile_id, start_date, end_date, status) VALUES ($1, '2026-12-16', '2026-12-17', 'APPROVED')`, [w.nurse2]);
  const leave = (await call(closed.previewAddDays, w, { body: { days: unitsOf(['2026-12-15', '2026-12-16'], w.nurse2) } })).body.data;
  assert.deepEqual(leave.issues.map((i) => [i.service_date, i.staff_profile_id]), [['2026-12-16', w.nurse2]]);
  // A decided invoice on the day.
  await t.getClient().query(`INSERT INTO booking_daily_invoices (booking_id, service_date, status) VALUES ($1, '2026-12-20', 'REVOKED')`, [w.booking_id]);
  await check(on('2026-12-20'), /already decided/);
  assert.equal((await staffOn(w)).length, 1);
  // Open booking; stale screen; no reason.
  const open = await world({ status: 'ACTIVE', end: null });
  assert.match((await call(closed.previewAddDays, open, { body: { days: [unit('2026-11-20', open.nurse)] } })).body.data.blocks.join(), /completed or terminated/);
  const x = await world();
  const body = { days: [unit('2026-12-06', x.nurse)], reason: 'r' };
  assert.equal((await call(closed.addDays, x, { body: { ...body, expected: { first_day: '2026-12-01', last_day: '2026-12-04', staff_pay: 2500, invoiced: 4000 } } })).code, 409);
  assert.equal((await call(closed.addDays, x, { body: { ...body, reason: ' ' } })).code, 400);
  assert.equal(await earned(x.nurse), 0);
});
test('scattered days in one save, then an empty day between them', async () => {
  const w = await world();
  const { preview, result } = await add(w, [unit('2026-12-14', w.nurse), unit('2026-11-28', w.nurse2), unit('2026-12-10', w.nurse), unit('2026-12-11', w.nurse)]);
  assert.equal(result.code, 200, JSON.stringify(result.body));
  assert.deepEqual(preview.gaps.map((g) => [g.from, g.to, g.days]), [['2026-11-29', '2026-11-30', 2], ['2026-12-06', '2026-12-09', 4], ['2026-12-12', '2026-12-13', 2]]);
  assert.deepEqual((await staffOn(w)).map((a) => [a.s, a.e]), [['2026-11-28', '2026-11-28'], ['2026-12-01', '2026-12-05'], ['2026-12-10', '2026-12-11'], ['2026-12-14', '2026-12-14']]);
  assert.equal((await booking(w)).start_date, '2026-11-28');
  assert.equal((await booking(w)).actual_end_time, '2026-12-14 14:30:00');
  // 8 Dec was worked too: its pause splits in two. 12 and 13 Dec fill the other pause completely.
  const options = (await call(closed.getAddDaysOptions, w)).body.data;
  assert.equal(options.locked['2026-12-08'], undefined);
  assert.equal(options.locked['2026-12-10'], 'BOOKED');
  assert.equal(options.locked['2026-12-03'], 'MISSED');
  const more = await add(w, unitsOf(['2026-12-08', '2026-12-12', '2026-12-13'], w.nurse));
  assert.equal(more.result.code, 200, JSON.stringify(more.result.body));
  assert.deepEqual((await pausesOf(w)).map((p) => [p.a, p.b]), [['2026-11-28', '2026-12-01'], ['2026-12-05', '2026-12-08'], ['2026-12-08', '2026-12-10'], ['2026-12-11', '2026-12-12']]);
  assert.equal((await booking(w)).actual_end_time, '2026-12-14 14:30:00');
  assert.equal(await owes(w.booking_id), 28000);
  assert.equal(await earned(w.nurse), 15000);
  const { findUndecidedDays } = require('../services/undecidedDays');
  assert.deepEqual((await findUndecidedDays(t.getClient(), { booking_id: w.booking_id, through: '2026-12-20' })).map((d) => d.service_date).reverse(), ['2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04', '2026-12-05']);
});
test('a handover day: two staff paid, the client invoiced once, times recorded', async () => {
  const w = await world();
  const handover = { service_date: '2026-12-07', invoice: true, invoice_amount: 4000, staff: [{ staff_profile_id: w.nurse, pay: true, amount: 1000, out_time: '11:00' }, { staff_profile_id: w.nurse2, pay: true, amount: 1500, in_time: '10:30', out_time: '20:00' }] };
  const { preview, result } = await add(w, [unit('2026-12-06', w.nurse), handover, unit('2026-12-08', w.nurse2)]);
  assert.equal(result.code, 200, JSON.stringify(result.body));
  assert.equal(preview.totals.invoiced, 12000);
  assert.equal(await earned(w.nurse), 3500);
  assert.equal(await earned(w.nurse2), 4000);
  assert.equal(await owes(w.booking_id), 12000);
  assert.deepEqual((await staffOn(w)).map((a) => [a.id, a.s, a.e]), [[w.nurse, '2026-12-01', '2026-12-07'], [w.nurse2, '2026-12-07', '2026-12-08']]);
  const times = await all(`SELECT staff_profile_id AS id, to_char(in_time AT TIME ZONE 'Asia/Colombo', 'DD HH24:MI') AS i, to_char(out_time AT TIME ZONE 'Asia/Colombo', 'DD HH24:MI') AS o, hours_served::float AS h, salary_status AS s FROM staff_daily_attendance WHERE booking_id = $1 AND service_date = '2026-12-07'`, [w.booking_id]);
  assert.deepEqual(times.find((x) => x.id === w.nurse), { id: w.nurse, i: null, o: '07 11:00', h: null, s: 'PAID' });
  assert.deepEqual(times.find((x) => x.id === w.nurse2), { id: w.nurse2, i: '07 10:30', o: '07 20:00', h: 9.5, s: 'PAID' });
});
test('closed while paused: the days go in and the pause moves behind them', async () => {
  const w = await world({ end: '2026-12-05' });
  await t.getClient().query(`UPDATE bookings SET actual_end_time = '2026-12-20 14:30:00' WHERE booking_id = $1`, [w.booking_id]);
  await t.getClient().query(`INSERT INTO booking_pauses (booking_id, paused_date) VALUES ($1, '2026-12-05')`, [w.booking_id]);
  const { result } = await add(w, unitsOf(['2026-12-08', '2026-12-11'], w.nurse));
  assert.equal(result.code, 200, JSON.stringify(result.body));
  assert.deepEqual(await pausesOf(w), [{ a: '2026-12-05', b: '2026-12-08', done: true }, { a: '2026-12-08', b: '2026-12-11', done: true }, { a: '2026-12-11', b: null, done: false }]);
  assert.equal((await booking(w)).actual_end_time, '2026-12-20 14:30:00');
});
test('weekly days off do not break a stretch or make a pause', async () => {
  const w = await world({ end: '2026-12-04', repeat_days: [1, 2, 3, 4, 5] }); // 4 Dec 2026 is a Friday
  const { preview, result } = await add(w, unitsOf(['2026-12-07', '2026-12-08'], w.nurse));
  assert.equal(result.code, 200, JSON.stringify(result.body));
  assert.deepEqual([preview.gaps, await pausesOf(w)], [[], []]);
  assert.deepEqual((await staffOn(w)).map((a) => [a.s, a.e]), [['2026-12-01', '2026-12-08']]);
  const options = (await call(closed.getAddDaysOptions, w)).body.data;
  assert.deepEqual([options.locked['2026-12-05'], options.off_days], [undefined, ['2026-12-05', '2026-12-06']]);
  // Worked on the Saturday off after all, by the same person; on the Sunday by someone else.
  const more = await add(w, [unit('2026-12-05', w.nurse), unit('2026-12-06', w.nurse2)]);
  assert.equal(more.result.code, 200, JSON.stringify(more.result.body));
  assert.match(more.preview.notices.join(), /normally a day off/);
  assert.deepEqual((await staffOn(w)).map((a) => [a.id, a.s, a.e]), [[w.nurse, '2026-12-01', '2026-12-08'], [w.nurse2, '2026-12-06', '2026-12-06']]);
  const after = (await call(closed.getAddDaysOptions, w)).body.data;
  assert.deepEqual([after.locked['2026-12-05'], after.locked['2026-12-06'], after.off_days], ['BOOKED', 'BOOKED', []]);
  assert.equal((await call(closed.previewAddDays, w, { body: { days: [unit('2026-12-05', w.nurse)] } })).body.data.ok, false);
  assert.match((await call(closed.previewAddDays, w, { body: { days: [unit('2026-12-12', w.nurse)] } })).body.data.notices.join(), /normally a day off/);
});
test('money already left on the booking pays for the added days before the wallet', async () => {
  const w = await world({ wallet: 10000 });
  await t.getClient().query(`INSERT INTO transactions (client_id, booking_id, category, transaction_type, amount, payment_method, status, notes) VALUES ($1, $2, 'BOOKING_PAYMENT', 'CREDIT', 4000, 'CASH', 'COMPLETED', 'x')`, [w.client_id, w.booking_id]);
  await t.getClient().query(`INSERT INTO booking_payment_tracking (booking_id, client_id, amount_received, payment_method, status, verified_at) VALUES ($1, $2, 4000, 'CASH', 'VERIFIED', NOW())`, [w.booking_id, w.client_id]);
  const { result } = await add(w, [unit('2026-12-06', w.nurse)]);
  assert.equal(result.code, 200, JSON.stringify(result.body));
  assert.equal(await owes(w.booking_id), 0);
  assert.equal(await wallet(w), 10000); // 10,000 + 4,000 paid − 4,000 charged
});
test('the nightly run finds nothing to do on a booking with added days', async () => {
  const w = await world();
  await add(w, unitsOf(['2026-12-06', '2026-12-07'], w.nurse));
  assert.equal((await all(`SELECT 1 FROM booking_staff_assignments a JOIN bookings b USING (booking_id) WHERE b.booking_id = $1 AND (a.status = 'ACTIVE' OR b.status IN ('ACTIVE', 'OVERDUE'))`, [w.booking_id])).length, 0);
});
test('shift-based: a shift before the start and two shifts on the same added days', async () => {
  const w = await world({ model: 'SHIFT_BASED' });
  const [day, night] = w.slots;
  const mk = (list, who, slot, times) => unitsOf(list, who, { amount: 2000, invoice_amount: 3000, slot, ...times });
  const problems = async (days) => (await call(closed.previewAddDays, w, { body: { days } })).body.data.issues.map((i) => i.message).join();
  assert.match(await problems([unit('2026-12-06', w.nurse)]), /which shift/);
  assert.match(await problems([...mk(['2026-12-08'], w.nurse, day), ...mk(['2026-12-08'], w.nurse, night)]), /another shift of this booking/);
  assert.match(await problems(mk(['2026-12-03'], w.nurse2, day)), /already on the booking/);
  // The night shift of 1-5 Dec has nobody on it, so it can still be added.
  const options = (await call(closed.getAddDaysOptions, w)).body.data;
  assert.deepEqual(options.free_shifts['2026-12-03'], [night]);
  const a = await add(w, [...mk(['2026-12-08', '2026-12-09', '2026-11-30'], w.nurse, day), ...mk(['2026-12-08', '2026-12-09'], w.nurse2, night, { in_time: '19:00', out_time: '07:00' })]);
  assert.equal(a.result.code, 200, JSON.stringify(a.result.body));
  assert.deepEqual((await all(`SELECT DISTINCT hours_served::float AS h, (out_time - in_time)::text AS d FROM staff_daily_attendance WHERE booking_id = $1 AND in_time IS NOT NULL`, [w.booking_id])), [{ h: 12, d: '12:00:00' }]);
  assert.equal(await earned(w.nurse), 6000);
  assert.equal(await earned(w.nurse2), 4000);
  assert.equal(await owes(w.booking_id), 15000);
  assert.equal((await all(`SELECT 1 FROM booking_pauses WHERE booking_id = $1`, [w.booking_id])).length, 1);
  assert.equal((await one(`SELECT effective_from_date::text AS d FROM booking_shift_patterns WHERE pattern_id = $1`, [w.pattern_id])).d, '2026-11-30');
  assert.equal((await booking(w)).actual_end_time, '2026-12-09 14:30:00');
});

test('a Wednesday-only shift: the other days inside the booking can be added', async () => {
  const w = await world({ model: 'SHIFT_BASED', start: '2026-12-23', end: '2026-12-26' });
  await t.getClient().query(`DELETE FROM booking_shift_slots WHERE shift_slot_id = $1`, [w.slots[1]]);
  await t.getClient().query(`UPDATE booking_shift_slots SET repeat_days = '{3}', duration_hours = 24, start_time = '08:00' WHERE shift_slot_id = $1`, [w.slots[0]]);
  const options = (await call(closed.getAddDaysOptions, w)).body.data;
  assert.deepEqual([options.locked, options.off_days], [{ '2026-12-23': 'MISSED' }, ['2026-12-24', '2026-12-25', '2026-12-26']]);
  const { preview, result } = await add(w, [
    ...unitsOf(['2026-12-24', '2026-12-26'], w.nurse, { slot: w.slots[0], in_time: '08:00', out_time: '08:00' }), unit('2026-12-25', w.nurse2, { slot: w.slots[0] }), unit('2026-12-27', w.nurse, { slot: w.slots[0] })]);
  assert.equal(result.code, 200, JSON.stringify(result.body));
  assert.deepEqual(preview.gaps, []);
  assert.equal(await earned(w.nurse), 7500);
  assert.equal(await earned(w.nurse2), 2500);
  assert.equal(await owes(w.booking_id), 16000);
  assert.deepEqual((await staffOn(w)).map((a) => [a.id, a.s, a.e]), [[w.nurse, '2026-12-23', '2026-12-27'], [w.nurse2, '2026-12-25', '2026-12-25']]);
  assert.equal((await all(`SELECT 1 FROM booking_pauses WHERE booking_id = $1`, [w.booking_id])).length, 0);
});

// ── 4. reopen ────────────────────────────────────────────────────────────────
test('reopening brings the booking back paused, and it resumes with staff', async () => {
  const w = await world({ status: 'TERMINATED' });
  assert.equal((await call(closed.reopenBooking, w, { body: {} })).code, 400);
  const r = await call(closed.reopenBooking, w, { body: { reason: 'Closed by mistake', expected_status: 'TERMINATED' } });
  assert.equal(r.code, 200, JSON.stringify(r.body));
  const b = await booking(w);
  assert.deepEqual([b.status, b.actual_end_time, b.assigned_staff_id], ['PAUSED', null, null]);
  const p = await all(`SELECT paused_date::text AS d, resumed_at FROM booking_pauses WHERE booking_id = $1`, [w.booking_id]);
  assert.deepEqual(p, [{ d: '2026-12-05', resumed_at: null }]);
  assert.equal((await call(closed.reopenBooking, w, { body: { reason: 'again' } })).code, 409);
  const res = await call(bookings.resumeWithStaff, w, { body: { staff_profile_id: w.nurse, service_start_date: '2026-12-06', daily_rate: 2500 } });
  assert.equal(res.code, 200, JSON.stringify(res.body));
  assert.equal(await statusOf(w), 'ACTIVE');
});
test('reopening a shift booking closes its old pattern so a new one can be set up', async () => {
  const w = await world({ model: 'SHIFT_BASED' });
  assert.equal((await call(closed.reopenBooking, w, { body: { reason: 'x' } })).code, 200);
  assert.deepEqual(await one(`SELECT status, effective_to_date::text AS d FROM booking_shift_patterns WHERE pattern_id = $1`, [w.pattern_id]), { status: 'SUPERSEDED', d: '2026-12-05' });
  assert.equal((await call(bookings.resumeBooking, w)).code, 200);
  const r = await call(shifts.createOrChangeShiftPattern, w, { body: { shift_count: 1, slots: [{ shift_number: 1, start_time: '08:00', duration_hours: 8 }] } });
  assert.equal(r.code, 201, JSON.stringify(r.body));
});

// ── 5. undo revoke ───────────────────────────────────────────────────────────
const ledger = (w) => one(
  `SELECT (SELECT COUNT(*) FROM transactions WHERE booking_id = $1 AND amount > 0)::int AS n, (SELECT amount_paid::float FROM bookings WHERE booking_id = $1) AS paid,
          (SELECT COALESCE(SUM(p.amount), 0)::float FROM daily_invoice_payments p JOIN booking_daily_invoices d USING (daily_invoice_id) WHERE d.booking_id = $1) AS on_days`, [w.booking_id]);
const setUpDays = async (o) => {
  const w = await world({ status: 'ACTIVE', end: null, ...o });
  const decisions = ['2026-12-02', '2026-12-03'].map((d) => ({ service_date: d, assignment_id: w.assignment_id, pay: true, amount: 2500, invoice: true, invoice_amount: 4000 }));
  const r = await call(closed.decideDays, w, { body: { decisions } });
  assert.equal(r.code, 200, JSON.stringify(r.body));
  // One transaction has one NOW(): date these payments earlier, as they are in real life.
  for (const table of ['transactions', 'booking_payment_tracking']) await t.getClient().query(`UPDATE ${table} SET created_at = created_at - interval '1 day' WHERE booking_id = $1`, [w.booking_id]);
  return w;
};
const snapshot = async (w) => ({ ...(await ledger(w)), owes: await owes(w.booking_id), wallet: await wallet(w), earned: await earned(w.nurse) });
const revoke = async (w, settlement_action, date = '2026-12-02') => {
  const r = await call(attendance.revokeDays, w, { body: { targets: [{ service_date: date }], reason: 'mistake', password: t.PASSWORD, settlement_action } });
  assert.equal(r.code, 200, JSON.stringify(r.body));
};
const undo = (w, part = 'BOTH', date = '2026-12-02') => call(closed.undoRevoke, w, { body: { service_date: date, part, reason: 'Was right' } });

test('undoing a revoke puts everything back exactly, whatever was done with the money', async () => {
  for (const [funds, action] of [[20000, 'WALLET_REFUND'], [8000, 'WALLET_REFUND'], [4000, 'WALLET_REFUND'], [0, 'WALLET_REFUND'], [8000, 'NO_REFUND'], [8000, 'WALLET_REFUND_EXTEND']]) {
    const w = await setUpDays({ wallet: funds });
    const was = await snapshot(w);
    await revoke(w, action);
    const r = await undo(w);
    assert.equal(r.code, 200, `${funds} ${action}: ${JSON.stringify(r.body)}`);
    assert.deepEqual(await snapshot(w), was, `${funds} ${action}`);
    assert.equal((await undo(w)).code, 409); // nothing left to undo
  }
});
test('a refund that was used for another unpaid day of the booking is taken back from that payment', async () => {
  const w = await setUpDays({ wallet: 4000 }); // 2 Dec is paid, 3 Dec is not
  await revoke(w, 'WALLET_REFUND');
  assert.equal(await owes(w.booking_id), 0);
  const r = await undo(w);
  assert.equal(r.code, 200, JSON.stringify(r.body));
  assert.equal(r.body.data.invoices[0].from_later_payments, 4000);
  assert.equal(await owes(w.booking_id), 4000);
  assert.equal(await wallet(w), 0);
});
test('only the pay, or only the invoice, can be put back', async () => {
  const w = await setUpDays({ wallet: 8000 });
  await revoke(w, 'WALLET_REFUND');
  assert.equal((await undo(w, 'PAY')).code, 200);
  assert.equal(await earned(w.nurse), 5000);
  assert.equal(await wallet(w), 4000);
  assert.equal((await undo(w, 'INVOICE')).code, 200);
  assert.equal(await wallet(w), 0);
});
test('undo is refused when the refund left the company or was spent, and changes nothing', async () => {
  const bank = await setUpDays({ wallet: 8000 });
  await revoke(bank, 'BANK_REFUND');
  const refused = await undo(bank);
  assert.equal(refused.code, 409);
  assert.match(refused.body.message, /refunded to the client/);
  assert.equal(await earned(bank.nurse), 2500);

  const spent = await setUpDays({ wallet: 8000 });
  await revoke(spent, 'WALLET_REFUND');
  await t.getClient().query(`UPDATE client_profiles SET wallet_balance = 1000 WHERE client_profile_id = $1`, [spent.client_id]);
  await t.getClient().query(`UPDATE bookings SET wallet_earmarked = 0 WHERE booking_id = $1`, [spent.booking_id]);
  const r = await undo(spent);
  assert.equal(r.code, 409, JSON.stringify(r.body));
  assert.match(r.body.message, /already been spent/);
  assert.equal(await earned(spent.nurse), 2500);
  assert.equal((await undo(spent, 'PAY')).code, 200);
});

// ── 6. ledger health ─────────────────────────────────────────────────────────
test('ledger health reports a client who owes on one booking while another holds their money', async () => {
  const w = await setUpDays({ wallet: 0 });
  const o = await one(`INSERT INTO bookings (client_id, patient_id, service_type, status, service_model, start_date, daily_rate) VALUES ($1, $2, 'NURSE', 'ACTIVE', 'LIVE_IN', '2026-12-06', 1) RETURNING booking_id`, [w.client_id, w.patient_id]);
  await t.getClient().query(`INSERT INTO transactions (client_id, booking_id, category, transaction_type, amount, payment_method, status, notes) VALUES ($1, $2, 'BOOKING_PAYMENT', 'CREDIT', 5000, 'CASH', 'COMPLETED', 'x')`, [w.client_id, o.booking_id]);
  const { ALL_CHECKS } = require('../services/ledgerHealth');
  const check = ALL_CHECKS.find((k) => k.key === 'money_on_other_booking');
  const real = t.db.pool.connect; // the check opens its own read-only transaction
  t.db.pool.connect = async () => ({ query: (s, p) => (/^(BEGIN|ROLLBACK)/.test(s.trim()) ? Promise.resolve() : t.getClient().query(s, p)), release() {} });
  const rows = await check.run();
  t.db.pool.connect = real;
  const mine = rows.filter((r) => r.client_id === w.client_id);
  assert.equal(mine.length, 1);
  assert.equal(mine[0].amount, 5000);
  console.log(`   (${rows.length - 1} real client(s) reported on the local copy)`);
});
