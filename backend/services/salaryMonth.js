// "Which month's salary is this for?" — a label on payouts, bonuses, deductions and advances,
// separate from the date they were made. It never changes a balance. Months are 'YYYY-MM' in the
// API and the 1st of the month in the database.
const FIRST_MONTH = '2026-11';

const thisMonth = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Colombo', year: 'numeric', month: '2-digit' })
  .format(new Date()).slice(0, 7);
const nextMonth = (m) => {
  const [y, mo] = m.split('-').map(Number);
  return mo === 12 ? `${y + 1}-01` : `${y}-${String(mo + 1).padStart(2, '0')}`;
};

/** The 1st of the month to store, or throws (httpStatus 400). Allows up to next month. */
function toDbMonth(value) {
  const fail = (message) => Object.assign(new Error(message), { httpStatus: 400 });
  if (!value) throw fail('Choose which month this salary is for.');
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(String(value))) throw fail('Choose a valid salary month.');
  if (value < FIRST_MONTH) throw fail('The salary month cannot be before November 2026.');
  if (value > nextMonth(thisMonth())) throw fail('The salary month cannot be later than next month.');
  return `${value}-01`;
}

/** For entries where the month is optional: the chosen one, else the month of the entry date. */
function toDbMonthOr(value, date) {
  if (value) return toDbMonth(value);
  const m = /^\d{4}-\d{2}/.test(String(date || '')) ? String(date).slice(0, 7) : thisMonth();
  return `${m < FIRST_MONTH ? FIRST_MONTH : m}-01`;
}

/** Adds the columns and, only when first added, labels everything already recorded. */
async function ensureSalaryMonth(executor) {
  const has = async (table) => (await executor.query(
    `SELECT 1 FROM information_schema.columns WHERE table_name = $1 AND column_name = 'salary_month' AND table_schema = current_schema()`,
    [table])).rows.length > 0;
  const conn = executor.pool ? await executor.pool.connect() : executor;
  const added = [];
  try {
    await conn.query('BEGIN');
    if (!(await has('staff_payments_tracking'))) {
      await conn.query(`ALTER TABLE staff_payments_tracking ADD COLUMN salary_month DATE`);
      // Existing payouts are November's, except those that only cover December days.
      await conn.query(`UPDATE staff_payments_tracking SET salary_month =
        CASE WHEN period_from >= DATE '2026-12-01' THEN DATE '2026-12-01' ELSE DATE '2026-11-01' END`);
      added.push('staff_payments_tracking');
    }
    if (!(await has('transactions'))) {
      await conn.query(`ALTER TABLE transactions ADD COLUMN salary_month DATE`);
      await conn.query(`UPDATE transactions SET salary_month = DATE '2026-11-01'
        WHERE staff_profile_id IS NOT NULL AND category::text IN ('STAFF_BONUS', 'STAFF_DEDUCTION', 'STAFF_ADVANCE')`);
      added.push('transactions');
    }
    await conn.query('COMMIT');
    return added;
  } catch (e) {
    await conn.query('ROLLBACK');
    throw e;
  } finally {
    if (executor.pool) conn.release();
  }
}

module.exports = { FIRST_MONTH, toDbMonth, toDbMonthOr, ensureSalaryMonth };
