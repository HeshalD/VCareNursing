// Tests for the shared salary ledger (reversals, repeat assignments, corrections, late entries).
//
// Needs the LOCAL development database. Everything, including the view, is created inside a
// transaction that is rolled back. NEVER point this at a real database.

require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const db = require('../config/db');
const { SALARY_LEDGER_VIEW_SQL, getSalaryBreakdown, getSalaryEarnedBefore } = require('../services/salaryLedger');

if (/amazonaws|rds\./i.test(process.env.DB_HOST || '')) {
  throw new Error('Refusing to run: DB_HOST looks like a real (AWS) database');
}

let c;
let staff;
let booking;

const salary = (type, amount, workDate, enteredAt = workDate) => c.query(
  `INSERT INTO transactions (staff_profile_id, booking_id, category, transaction_type, amount, status, notes, created_at)
   VALUES ($1, $2, 'STAFF_SALARY', $3, $4, 'COMPLETED', $5, $6::date + TIME '12:00')`,
  [staff, booking, type, amount,
   type === 'DEBIT' ? `Reversal of ${workDate} salary — test` : `Daily earnings from booking x (${workDate})`, enteredAt]);

const assign = (from, to) => c.query(
  `INSERT INTO booking_staff_assignments (booking_id, staff_profile_id, service_start_date, service_end_date, daily_rate, status)
   VALUES ($1, $2, $3, $4, 3000, 'COMPLETED')`, [booking, staff, from, to]);

const sum = (rows) => rows.reduce((s, r) => s + Number(r.total_salary_earned), 0);

test.before(async () => {
  c = await db.pool.connect();
  await c.query('BEGIN');
  await c.query(SALARY_LEDGER_VIEW_SQL);
  const r = await c.query(
    `SELECT sp.staff_profile_id, b.booking_id
     FROM staff_profiles sp, bookings b
     WHERE NOT EXISTS (SELECT 1 FROM transactions t WHERE t.staff_profile_id = sp.staff_profile_id)
       AND NOT EXISTS (SELECT 1 FROM booking_staff_assignments a WHERE a.staff_profile_id = sp.staff_profile_id)
     LIMIT 1`);
  assert.ok(r.rows[0], 'need a staff member with no history in the local database');
  ({ staff_profile_id: staff, booking_id: booking } = r.rows[0]);
});

test.after(async () => {
  await c.query('ROLLBACK');
  c.release();
  await db.pool.end();
});

test.beforeEach(() => c.query('SAVEPOINT s'));
test.afterEach(() => c.query('ROLLBACK TO SAVEPOINT s'));

test('a reversal is subtracted, not added', async () => {
  await assign('2001-03-01', '2001-03-03');
  for (const d of ['2001-03-01', '2001-03-02', '2001-03-03']) await salary('CREDIT', 3000, d);
  await salary('DEBIT', 3000, '2001-03-03');
  const rows = await getSalaryBreakdown(c, staff);
  assert.equal(sum(rows), 6000);
  assert.equal(rows[0].days_worked, 2);
});

test('two assignments on one booking count each payment once', async () => {
  await assign('2001-03-01', '2001-03-02');
  await assign('2001-03-10', '2001-03-10');
  for (const d of ['2001-03-01', '2001-03-02', '2001-03-10']) await salary('CREDIT', 3000, d);
  const rows = await getSalaryBreakdown(c, staff, { year: 2001, month: 3 });
  assert.equal(sum(rows), 9000);
  assert.deepEqual(rows.map((r) => r.days_worked), [1, 2]);
});

test('a late reversal stays in the month worked', async () => {
  await assign('2001-03-01', null);
  await salary('CREDIT', 3000, '2001-03-31');
  await salary('DEBIT', 3000, '2001-03-31', '2001-04-05');
  assert.equal(sum(await getSalaryBreakdown(c, staff, { year: 2001, month: 3 })), 0);
  assert.equal((await getSalaryBreakdown(c, staff, { year: 2001, month: 4 })).length, 0);
  assert.equal(Number(await getSalaryEarnedBefore(c, staff, 2001, 4)), 0);
});

test('money with no assignment is still counted', async () => {
  await salary('CREDIT', 2500, '2001-03-05');
  assert.equal(sum(await getSalaryBreakdown(c, staff)), 2500);
});

test('no controller totals STAFF_SALARY without its sign', () => {
  const dir = path.join(__dirname, '..', 'controllers');
  const offenders = [];
  for (const file of fs.readdirSync(dir)) {
    const src = fs.readFileSync(path.join(dir, file), 'utf8');
    // The two shapes that caused the bug: summing the unsigned amount, or counting credits only.
    for (const re of [
      /SUM\(CASE WHEN category = 'STAFF_SALARY'\s+(AND transaction_type = 'CREDIT' )?THEN amount/,
      /SUM\((t\.)?amount\)[^`]{0,300}?category = 'STAFF_SALARY'(?!_)/,
      /category::text = 'STAFF_SALARY' THEN amount/,
    ]) if (re.test(src)) offenders.push(`${file}: ${re}`);
  }
  assert.deepEqual(offenders, []);
});
