// services/ceftExport.js
// Builds the rows of the Sampath Bank bulk CEFT/SLIPS salary file for care staff.
// Read-only: it never records a payout or touches a balance.
//
// Amount for a period [from, to]: the part of the staff member's unpaid balance that was earned in
// that period, treating payouts as settling the oldest earnings first. So money earned after `to` is
// taken off the balance before looking at the period. With no dates, the whole balance.

// LankaClear bank codes, matched against the free-text bank_name. Order matters.
const BANKS = [
  ['7010', /^(boc|bankofceylon)/],
  ['7135', /^peoples?bank/],
  ['7056', /^(commercial|commecial|combank)/],
  ['7278', /^sampath/],
  ['7083', /^(hnb|hattonnational)/],
  ['7719', /^(nsb|nationalsavings)/],
  ['7287', /^seylan/],
  ['7162', /^(ntb|nationstrust)/],
  ['7454', /^dfcc/],
  ['7214', /^(ndb|nationaldevelopment)/],
  ['7311', /^(panasia|pabc)/],
  ['7092', /^hsbc/],
  ['7755', /^(rdb|regionaldevelopment)/],
  ['7728', /^(sdb|sanasa)/],
  ['7302', /^union/],
  ['7463', /^amana/],
  ['7481', /^cargills/],
  ['7038', /^standardchartered/],
];

const bankCodeFor = (bankName) => {
  const key = String(bankName || '').toLowerCase().replace(/[^a-z]/g, '');
  const hit = BANKS.find(([, re]) => re.test(key));
  return hit ? hit[0] : '';
};

const round2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;

const periodAmount = ({ balance, earnedInPeriod, earnedAfter, allTime }) => {
  const owed = Math.max(0, Number(balance) || 0);
  if (allTime) return round2(owed);
  return round2(Math.max(0, Math.min(Number(earnedInPeriod) || 0, owed - Math.max(0, Number(earnedAfter) || 0))));
};

// How much of the period's earnings payouts have settled, whenever they were paid: payouts settle the
// oldest earnings first. All time = everything paid out.
const paidForPeriod = ({ totalPaid, earnedBefore, earnedInPeriod, allTime }) => {
  const paid = Number(totalPaid) || 0;
  if (allTime) return round2(paid);
  return round2(Math.max(0, Math.min(Number(earnedInPeriod) || 0, paid - (Number(earnedBefore) || 0))));
};

const localMobile = (m) => {
  const d = String(m || '').replace(/\D/g, '');
  return d.startsWith('94') && d.length === 11 ? `0${d.slice(2)}` : d.slice(0, 15);
};

// The day a ledger row (alias `t`) belongs to. Salary rows go by the day WORKED, so a day confirmed
// late (or reversed later) stays in its own month: the attendance record first, then the date written
// in the note, then the date the row was made. Everything else goes by the date it was made.
// WORK_DAY_SQL needs WORK_DAY_JOIN in the same FROM clause.
const WORK_DAY_JOIN = `
  LEFT JOIN (
    SELECT u.txn, MIN(u.service_date) AS service_date
    FROM (
      SELECT salary_transaction_id AS txn, service_date FROM staff_daily_attendance WHERE salary_transaction_id IS NOT NULL
      UNION ALL
      SELECT reversal_transaction_id, service_date FROM staff_daily_attendance WHERE reversal_transaction_id IS NOT NULL
    ) u
    GROUP BY u.txn
  ) wd ON wd.txn = t.transaction_id`;

const WORK_DAY_SQL = `
  CASE WHEN t.category::text = 'STAFF_SALARY' THEN COALESCE(
    wd.service_date,
    substring(t.notes from '([0-9]{4}-[0-9]{2}-[0-9]{2}) salary')::date,
    to_date(substring(t.notes from 'Daily earnings for [A-Za-z]{3} ([A-Za-z]{3} [0-9]{2} [0-9]{4})'), 'Mon DD YYYY'),
    CASE WHEN t.transaction_type = 'CREDIT' THEN substring(t.notes from '[(]([0-9]{4}-[0-9]{2}-[0-9]{2})[)]')::date END,
    (t.created_at AT TIME ZONE 'Asia/Colombo')::date
  ) ELSE (t.created_at AT TIME ZONE 'Asia/Colombo')::date END`;

// Per-staff figures for [$1, $2] (Asia/Colombo days, inclusive; both null = all time). Shared by the
// bank file and the Staff salaries page so the table, the summary and the file always agree.
// Join it after `staff_profiles sp`. Columns: in_period / after_period (salary + bonus, reversals
// netted off), days_worked (distinct days with salary left after reversals), before_period, advances,
// deductions (money taken off), pay.total_paid (all non-voided
// payouts; feed it to paidForPeriod).
// Both subqueries are grouped once for all staff: a per-staff lateral took ~25s on the full list.
const PERIOD_FIGURES_JOIN = `
     LEFT JOIN (
       SELECT x.staff_profile_id,
              COUNT(DISTINCT x.day) FILTER (WHERE x.cat = 'STAFF_SALARY' AND x.day_net > 0
                                      AND ($1::date IS NULL OR x.day >= $1::date)
                                      AND ($2::date IS NULL OR x.day <= $2::date)) AS days_worked,
              SUM(x.signed) FILTER (WHERE x.cat IN ('STAFF_SALARY', 'STAFF_BONUS')
                                      AND ($1::date IS NULL OR x.day >= $1::date)
                                      AND ($2::date IS NULL OR x.day <= $2::date)) AS in_period,
              SUM(x.signed) FILTER (WHERE x.cat IN ('STAFF_SALARY', 'STAFF_BONUS')
                                      AND $2::date IS NOT NULL AND x.day > $2::date) AS after_period,
              SUM(x.signed) FILTER (WHERE x.cat IN ('STAFF_SALARY', 'STAFF_BONUS')
                                      AND $1::date IS NOT NULL AND x.day < $1::date) AS before_period,
              SUM(x.debit_signed) FILTER (WHERE x.cat = 'STAFF_ADVANCE'
                                      AND ($1::date IS NULL OR x.day >= $1::date)
                                      AND ($2::date IS NULL OR x.day <= $2::date)) AS advances,
              SUM(x.debit_signed) FILTER (WHERE x.cat = 'STAFF_DEDUCTION'
                                      AND ($1::date IS NULL OR x.day >= $1::date)
                                      AND ($2::date IS NULL OR x.day <= $2::date)) AS deductions
       FROM (
         SELECT t.staff_profile_id, t.category::text AS cat,
                ${WORK_DAY_SQL} AS day,
                CASE WHEN t.transaction_type = 'DEBIT' THEN -t.amount ELSE t.amount END AS signed,
                CASE WHEN t.transaction_type = 'DEBIT' THEN t.amount ELSE -t.amount END AS debit_signed,
                SUM(CASE WHEN t.transaction_type = 'DEBIT' THEN -t.amount ELSE t.amount END)
                  OVER (PARTITION BY t.staff_profile_id, t.category, ${WORK_DAY_SQL}) AS day_net
         FROM transactions t
         ${WORK_DAY_JOIN}
         WHERE t.staff_profile_id IS NOT NULL
           AND t.category::text IN ('STAFF_SALARY', 'STAFF_BONUS', 'STAFF_ADVANCE', 'STAFF_DEDUCTION')
           AND t.status::text = 'COMPLETED'
       ) x
       GROUP BY x.staff_profile_id
     ) e ON e.staff_profile_id = sp.staff_profile_id
     LEFT JOIN (
       SELECT p.staff_profile_id, SUM(p.amount_paid) AS total_paid
       FROM staff_payments_tracking p
       WHERE p.status IS DISTINCT FROM 'VOIDED'
       GROUP BY p.staff_profile_id
     ) pay ON pay.staff_profile_id = sp.staff_profile_id`;

// One DB row → { row, problems }. A row with any problem must not go to the bank as it is.
const buildLine = (s, { amount, remarks, senderMobile }) => {
  const account = String(s.account_number || '').replace(/[\s-]/g, '');
  const bankCode = bankCodeFor(s.bank_name);
  const branchRaw = String(s.branch_code || '').trim() || (/^\d{3}$/.test(String(s.branch_name || '').trim()) ? String(s.branch_name).trim() : '');
  const branchCode = /^\d{3}$/.test(branchRaw) ? branchRaw : '';

  const problems = [];
  if (!s.account_number) problems.push('No bank account');
  else {
    if (!/^\d+$/.test(account)) problems.push('Account number is not all digits');
    if (!bankCode) problems.push(`Unknown bank "${s.bank_name}"`);
    if (!branchCode) problems.push('Missing branch code');
  }

  return {
    problems,
    row: {
      company_ref: String(s.staff_code || '').replace(/[^A-Za-z0-9]/g, '').slice(0, 20),
      beneficiary_name: String(s.account_holder_name || s.full_name || '').replace(/\s+/g, ' ').trim().slice(0, 40),
      account_no: account,
      bank_code: bankCode,
      branch_code: branchCode,
      amount,
      remarks: String(remarks || '').slice(0, 10),
      nic: String(s.nic_number || '').replace(/\s/g, '').slice(0, 12),
      sender_mobile: String(senderMobile || '').replace(/[^\d+]/g, '').slice(0, 15),
      receiver_mobile: localMobile(s.mobile_number),
      email: String(s.email || '').slice(0, 100),
    },
  };
};

// from/to: 'YYYY-MM-DD' (Asia/Colombo days, inclusive) or both null for all time.
const buildCeftExport = async (db, { from = null, to = null, remarks = '', senderMobile = '' }) => {
  const allTime = !from && !to;
  const result = await db.query(
    `SELECT sp.staff_profile_id, sp.staff_code, sp.full_name, sp.nic_number,
            sp.current_earnings AS balance, u.mobile_number, u.email,
            sba.account_holder_name, sba.bank_name, sba.branch_name, sba.branch_code, sba.account_number,
            COALESCE(e.in_period, 0) AS in_period, COALESCE(e.after_period, 0) AS after_period,
            COALESCE(e.advances, 0) AS advances, COALESCE(e.deductions, 0) AS deductions,
            COALESCE(e.before_period, 0) AS before_period, COALESCE(pay.total_paid, 0) AS total_paid,
            COALESCE(e.days_worked, 0) AS days_worked
     FROM staff_profiles sp
     JOIN users u ON u.user_id = sp.user_id
     LEFT JOIN LATERAL (
       SELECT account_holder_name, bank_name, branch_name, branch_code, account_number
       FROM staff_bank_accounts
       WHERE staff_profile_id = sp.staff_profile_id AND is_active IS NOT FALSE
       ORDER BY created_at DESC LIMIT 1
     ) sba ON true
     ${PERIOD_FIGURES_JOIN}
     WHERE sp.current_earnings > 0
     ORDER BY sp.staff_code`,
    [from, to]
  );

  const ready = [];
  const skipped = [];
  for (const s of result.rows) {
    const amount = periodAmount({ balance: s.balance, earnedInPeriod: s.in_period, earnedAfter: s.after_period, allTime });
    if (amount <= 0) continue;
    const { row, problems } = buildLine(s, { amount, remarks, senderMobile });
    const entry = {
      ...row, staff_profile_id: s.staff_profile_id, staff_code: s.staff_code, full_name: s.full_name,
      // Period breakdown shown beside the bank columns: AMOUNT is the payable.
      days_worked: Number(s.days_worked), earnings: round2(s.in_period), advances: round2(s.advances),
      payouts: paidForPeriod({ totalPaid: s.total_paid, earnedBefore: s.before_period, earnedInPeriod: s.in_period, allTime }), deductions: round2(s.deductions),
    };
    if (problems.length) skipped.push({ ...entry, bank_name: s.bank_name || '', branch_name: s.branch_name || '', problems });
    else ready.push(entry);
  }
  return { ready, skipped };
};

module.exports = { WORK_DAY_JOIN, WORK_DAY_SQL, PERIOD_FIGURES_JOIN, buildCeftExport, bankCodeFor, periodAmount, paidForPeriod, buildLine };
