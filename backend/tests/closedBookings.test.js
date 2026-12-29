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

const daysOf = (list, over = {}) => list.map((d) => ({ service_date: d, pay: true, amount: 2500, invoice: true, invoice_amount: 4000, ...over }));
const statusOf = async (w) => (await booking(w)).status;
const add = async (w, { from, to, staff, days, ...rest }) => {
  const base = { staff_profile_id: staff || w.nurse, from, to, days, ...rest };
  const preview = await call(closed.previewAddDays, w, { body: base });
  assert.equal(preview.code, 200, JSON.stringify(preview.body));
  const p = preview.body.data;
  const expected = p.totals && { ...p.dates.from, staff_pay: p.totals.staff_pay, invoiced: p.totals.invoiced };
  const body = { ...base, expected, reason: 'Care continued' };
  return { preview: p, body, result: await call(closed.addDays, w, { body }) };
};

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
  const { preview, body, result } = await add(w, { from: '2026-12-06', to: '2026-12-07', days: daysOf(['2026-12-06', '2026-12-07']) });
  assert.equal(result.code, 200, JSON.stringify(result.body));
  assert.deepEqual(preview.totals, { staff_pay: 5000, invoiced: 8000, wallet_covers: 5000, left_owing: 3000 });
  assert.equal(preview.gap, null);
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
  const { result } = await add(w, { staff: w.nurse2, staff_rate: 2500, from: '2026-11-29', to: '2026-11-30', days: daysOf(['2026-11-29', '2026-11-30']) });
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
  const after = await add(w, { from: '2026-12-20', to: '2026-12-21', days: daysOf(['2026-12-20', '2026-12-21']) });
  assert.equal(after.result.code, 200, JSON.stringify(after.result.body));
  assert.deepEqual(after.preview.gap, { from: '2026-12-06', to: '2026-12-19', days: 14 });
  const before = await add(w, { from: '2026-11-15', to: '2026-11-15', days: daysOf(['2026-11-15']) });
  assert.equal(before.result.code, 200, JSON.stringify(before.result.body));
  const p = await all(`SELECT paused_date::text AS a, resumed_date::text AS b, resumed_at IS NOT NULL AS done FROM booking_pauses WHERE booking_id = $1 ORDER BY 1`, [w.booking_id]);
  assert.deepEqual(p, [{ a: '2026-11-15', b: '2026-12-01', done: true }, { a: '2026-12-05', b: '2026-12-20', done: true }]);
  assert.equal((await all(`SELECT 1 FROM booking_daily_invoices WHERE booking_id = $1`, [w.booking_id])).length, 3);
  assert.equal((await all(`SELECT 1 FROM booking_staff_assignments WHERE booking_id = $1 AND added_after_close`, [w.booking_id])).length, 2);
  // Another run straight after the added one stretches the added assignment.
  const more = await add(w, { from: '2026-12-22', to: '2026-12-22', days: daysOf(['2026-12-22']) });
  assert.equal(more.result.code, 200, JSON.stringify(more.result.body));
  assert.equal(more.preview.gap, null);
  assert.equal((await booking(w)).actual_end_time, '2026-12-22 14:30:00');
  assert.equal(await owes(w.booking_id), 16000);
});
test('pay only, invoice only and a skipped day', async () => {
  const w = await world({ wallet: 20000 });
  const days = [{ service_date: '2026-12-06', pay: true, amount: 1000, invoice: false }, { service_date: '2026-12-07', pay: false, invoice: false }, { service_date: '2026-12-08', pay: false, invoice: true, invoice_amount: 3500 }];
  const { result } = await add(w, { from: '2026-12-06', to: '2026-12-08', days });
  assert.equal(result.code, 200, JSON.stringify(result.body));
  assert.equal(await earned(w.nurse), 1000);
  assert.equal(await wallet(w), 16500);
  assert.equal(await owes(w.booking_id), 0);
  assert.deepEqual((await all(`SELECT salary_status AS s FROM staff_daily_attendance WHERE booking_id = $1 ORDER BY service_date`, [w.booking_id])).map((r) => r.s), ['PAID', 'SKIPPED', 'SKIPPED']);
  assert.deepEqual((await all(`SELECT status AS s FROM booking_daily_invoices WHERE booking_id = $1 ORDER BY service_date`, [w.booking_id])).map((r) => r.s), ['SKIPPED', 'SKIPPED', 'INVOICED']);
});
test('what blocks adding days', async () => {
  const w = await world();
  const check = async (body, words) => {
    const r = await call(closed.previewAddDays, w, { body: { staff_profile_id: w.nurse, ...body } });
    const text = r.code === 200 ? r.body.data.blocks.join(' ') : r.body.message;
    assert.match(text, words);
    if (r.code === 200) assert.equal(r.body.data.ok, false);
  };
  await check({ from: '2026-12-05', to: '2026-12-06' }, /overlap the booking/);
  await check({ from: '2099-01-01', to: '2099-01-02' }, /haven't happened/);
  await check({ from: '2026-10-01', to: '2026-11-10' }, /At most 31/);
  await check({ from: '2026-12-06', to: '2026-12-06', days: [{ service_date: '2026-12-06', pay: false, invoice: false }] }, /Every day is turned off/);
  // On another, already finished booking during those days.
  const o = await one(`INSERT INTO bookings (client_id, patient_id, service_type, status, service_model, start_date, daily_rate) VALUES ($1, $2, 'NURSE', 'COMPLETED', 'LIVE_IN', '2026-12-06', 1) RETURNING booking_id, booking_code`, [w.client_id, w.patient_id]);
  await t.getClient().query(`INSERT INTO booking_staff_assignments (booking_id, staff_profile_id, daily_rate, service_start_date, service_end_date, status) VALUES ($1, $2, 1, '2026-12-06', '2026-12-12', 'COMPLETED')`, [o.booking_id, w.nurse]);
  await check({ from: '2026-12-08', to: '2026-12-09' }, new RegExp(o.booking_code));
  const touching = (await call(closed.previewAddDays, w, { body: { staff_profile_id: w.nurse, from: '2026-12-12', to: '2026-12-13' } })).body.data;
  assert.equal(touching.ok, true, touching.blocks.join());
  assert.match(touching.notices.join(' '), /also on/);
  // A decided invoice on the day.
  await t.getClient().query(`INSERT INTO booking_daily_invoices (booking_id, service_date, status) VALUES ($1, '2026-12-20', 'REVOKED')`, [w.booking_id]);
  await check({ from: '2026-12-20', to: '2026-12-20' }, /already decided/);
  // Open booking; stale screen; no reason.
  const open = await world({ status: 'ACTIVE', end: null });
  assert.match((await call(closed.previewAddDays, open, { body: { staff_profile_id: open.nurse, from: '2026-11-20', to: '2026-11-20' } })).body.data.blocks.join(), /completed or terminated/);
  const x = await world();
  const body = { staff_profile_id: x.nurse, from: '2026-12-06', to: '2026-12-06', days: daysOf(['2026-12-06']), reason: 'r' };
  assert.equal((await call(closed.addDays, x, { body: { ...body, expected: { first_day: '2026-12-01', last_day: '2026-12-04', staff_pay: 2500, invoiced: 4000 } } })).code, 409);
  assert.equal((await call(closed.addDays, x, { body: { ...body, reason: ' ' } })).code, 400);
  assert.equal(await earned(x.nurse), 0);
});
test('money already left on the booking pays for the added days before the wallet', async () => {
  const w = await world({ wallet: 10000 });
  await t.getClient().query(`INSERT INTO transactions (client_id, booking_id, category, transaction_type, amount, payment_method, status, notes) VALUES ($1, $2, 'BOOKING_PAYMENT', 'CREDIT', 4000, 'CASH', 'COMPLETED', 'x')`, [w.client_id, w.booking_id]);
  await t.getClient().query(`INSERT INTO booking_payment_tracking (booking_id, client_id, amount_received, payment_method, status, verified_at) VALUES ($1, $2, 4000, 'CASH', 'VERIFIED', NOW())`, [w.booking_id, w.client_id]);
  const { result } = await add(w, { from: '2026-12-06', to: '2026-12-06', days: daysOf(['2026-12-06']) });
  assert.equal(result.code, 200, JSON.stringify(result.body));
  assert.equal(await owes(w.booking_id), 0);
  assert.equal(await wallet(w), 10000); // 10,000 + 4,000 paid − 4,000 charged
});
test('the nightly run finds nothing to do on a booking with added days', async () => {
  const w = await world();
  await add(w, { from: '2026-12-06', to: '2026-12-07', days: daysOf(['2026-12-06', '2026-12-07']) });
  assert.equal((await all(`SELECT 1 FROM booking_staff_assignments a JOIN bookings b USING (booking_id) WHERE b.booking_id = $1 AND (a.status = 'ACTIVE' OR b.status IN ('ACTIVE', 'OVERDUE'))`, [w.booking_id])).length, 0);
});
test('shift-based: a shift before the start and two shifts on the same added days', async () => {
  const w = await world({ model: 'SHIFT_BASED' });
  const [day, night] = w.slots;
  const mk = (list) => daysOf(list, { amount: 2000, invoice_amount: 3000 });
  const noShift = await call(closed.previewAddDays, w, { body: { staff_profile_id: w.nurse, from: '2026-12-06', to: '2026-12-07' } });
  assert.match(noShift.body.data.blocks.join(), /which shift/);
  const a = await add(w, { from: '2026-12-08', to: '2026-12-09', shift_slot_id: day, days: mk(['2026-12-08', '2026-12-09']) });
  assert.equal(a.result.code, 200, JSON.stringify(a.result.body));
  const b = await add(w, { from: '2026-12-08', to: '2026-12-09', shift_slot_id: night, staff: w.nurse2, staff_rate: 2000, days: mk(['2026-12-08', '2026-12-09']) });
  assert.equal(b.result.code, 200, JSON.stringify(b.result.body));
  const before = await add(w, { from: '2026-11-30', to: '2026-11-30', shift_slot_id: day, days: mk(['2026-11-30']) });
  assert.equal(before.result.code, 200, JSON.stringify(before.result.body));
  assert.equal(await earned(w.nurse), 6000);
  assert.equal(await earned(w.nurse2), 4000);
  assert.equal(await owes(w.booking_id), 15000);
  assert.equal((await all(`SELECT 1 FROM booking_pauses WHERE booking_id = $1`, [w.booking_id])).length, 1);
  assert.equal((await one(`SELECT effective_from_date::text AS d FROM booking_shift_patterns WHERE pattern_id = $1`, [w.pattern_id])).d, '2026-11-30');
  assert.equal((await booking(w)).actual_end_time, '2026-12-09 14:30:00');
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
