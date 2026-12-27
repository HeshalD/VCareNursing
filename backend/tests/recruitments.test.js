// Staff recruitments: crediting, periods, salary pay and bulk import.
// Needs the LOCAL development database (migrated). Service tests are rolled back; the controller tests
// create their own rows, named "ZZ Recruit test", and delete them at the end.

require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });
const test = require('node:test');
const assert = require('node:assert/strict');
const XLSX = require('xlsx');
const db = require('../config/db');

if (/amazonaws|rds\./i.test(process.env.DB_HOST || '')) {
  throw new Error('Refusing to run: DB_HOST looks like a real (AWS) database');
}

// Nothing may leave the machine: messages and PDF uploads are stubbed before the controllers load.
const stub = (path, names) => {
  const real = require(path);
  for (const n of names || Object.keys(real)) if (typeof real[n] === 'function') real[n] = async () => 'https://example.test/x.pdf';
};
stub('../utils/metaWhatsapp');
stub('../utils/internalSalaryPdf');
const smsPath = ['../utils/sendSms', '../utils/sms'].find((p) => { try { require.resolve(p); return true; } catch { return false; } });
if (smsPath) {
  const k = require.resolve(smsPath);
  const real = require(smsPath);
  require.cache[k].exports = typeof real === 'function' ? Object.assign(async () => {}, real) : Object.fromEntries(Object.keys(real).map((n) => [n, async () => {}]));
}

const svc = require('../services/recruiterService');
const salary = require('../controllers/internalStaffSalaryController');
const staffCtrl = require('../controllers/staffController');
const appCtrl = require('../controllers/staffAppController');
const recruiterCtrl = require('../controllers/recruiterController');
const bulk = require('../controllers/bulkImportController');

const NAME = 'ZZ Recruit test';
const MONTH = '2027-02';
let c;
let actor;
let n = 0;
let prefix; // a number range no real user has, so cleanup can never touch a real account
const phone = () => `${prefix}${String(1000 + (n += 1))}`;

const call = (handler, req) => new Promise((resolve, reject) => {
  const res = {
    statusCode: 200,
    status(code) { this.statusCode = code; return this; },
    json(body) { resolve({ code: this.statusCode, body }); },
  };
  Promise.resolve(handler({ user: { user_id: actor, role: ['SUPER_ADMIN'] }, params: {}, query: {}, body: {}, ...req }, res)).catch(reject);
});

const recruiter = async (ex, { role = 'RECRUITER', status = 'Active', legacy = 0 } = {}) => {
  n += 1;
  const id = (await ex.query(
    `INSERT INTO internal_staff (full_name, role, email, status, base_salary, legacy_recruited_count)
     VALUES ($1, $2, $3, $4, 50000, $5) RETURNING id`,
    [`${NAME} R${n}`, role, `zz-recruit-${process.pid}-${n}@example.test`, status, legacy])).rows[0].id;
  await ex.query('INSERT INTO internal_staff_roles (staff_id, role) VALUES ($1, $2)', [id, role]);
  return id;
};
const staff = async (ex, createdAt = new Date()) => {
  const mobile = phone();
  const user = (await ex.query(
    `INSERT INTO users (password_hash, mobile_number, role) VALUES ('x', $1, ARRAY['NURSE'::user_role_enum]) RETURNING user_id`, [mobile])).rows[0].user_id;
  return (await ex.query(
    `INSERT INTO staff_profiles (user_id, full_name, staff_code, created_at) VALUES ($1, $2, $3, $4) RETURNING staff_profile_id`,
    [user, `${NAME} S${n}`, `ZZR-${process.pid}-${n}`, createdAt])).rows[0].staff_profile_id;
};
const sheetFor = async (ex, staffId, month = MONTH) => (await ex.query(
  `INSERT INTO internal_staff_salary_sheets (staff_id, month, basic_salary, epf_employee_applicable, etf_employer_applicable) VALUES ($1, $2, 50000, false, false) RETURNING *`, [staffId, month])).rows[0];
const credit = (ex, s, r, day, extra = {}) => svc.creditRecruiterForStaff(ex, { staff_profile_id: s, recruiter_id: r, recruited_on: day, ...extra });
const rolledBack = (fn) => async () => {
  await c.query('BEGIN');
  try { await fn(); } finally { await c.query('ROLLBACK'); }
};
const fails = async (action, code) => {
  await c.query('SAVEPOINT s');
  await assert.rejects(action, (e) => e.code === code);
  await c.query('ROLLBACK TO SAVEPOINT s');
};

const cleanup = async () => {
  await db.query(`DELETE FROM transactions WHERE internal_staff_id IN (SELECT id FROM internal_staff WHERE full_name LIKE '${NAME}%')`).catch(() => {});
  const users = (await db.query(`SELECT user_id FROM staff_profiles WHERE full_name LIKE '${NAME}%'`)).rows.map((r) => r.user_id);
  await db.query(`DELETE FROM staff_applications WHERE full_name LIKE '${NAME}%'`);
  await db.query(`DELETE FROM staff_wallet WHERE staff_profile_id IN (SELECT staff_profile_id FROM staff_profiles WHERE full_name LIKE '${NAME}%')`);
  await db.query(`DELETE FROM staff_profiles WHERE full_name LIKE '${NAME}%'`);
  await db.query('DELETE FROM users WHERE user_id = ANY($1::uuid[])', [users]);
  await db.query(`UPDATE internal_staff_salary_sheets SET transaction_id = NULL WHERE staff_id IN (SELECT id FROM internal_staff WHERE full_name LIKE '${NAME}%')`);
  await db.query(`DELETE FROM transactions WHERE internal_staff_id IN (SELECT id FROM internal_staff WHERE full_name LIKE '${NAME}%')`);
  await db.query(`DELETE FROM internal_staff_salary_sheets WHERE staff_id IN (SELECT id FROM internal_staff WHERE full_name LIKE '${NAME}%')`);
  await db.query(`DELETE FROM internal_staff WHERE full_name LIKE '${NAME}%'`);
  await db.query(`DELETE FROM import_batches WHERE original_filename = 'zz-recruit-test.xlsx'`);
};

test.before(async () => {
  c = await db.pool.connect();
  actor = (await db.query(`SELECT user_id FROM users WHERE 'SUPER_ADMIN' = ANY(role) LIMIT 1`)).rows[0].user_id;
  await cleanup();
  for (let i = 0; i < 1000 && !prefix; i += 1) {
    const p = `+9470${String(i).padStart(3, '0')}`;
    if (!(await db.query('SELECT 1 FROM users WHERE mobile_number LIKE $1 LIMIT 1', [`${p}%`])).rows.length) prefix = p;
  }
  assert.ok(prefix, 'no free test phone range');
});
test.after(async () => {
  c.release();
  await cleanup();
  await db.pool.end();
});

test('a recruiter is required and must hold the role', rolledBack(async () => {
  const s = await staff(c);
  await fails(() => credit(c, s, null), 'RECRUITER_REQUIRED');
  const sales = await recruiter(c, { role: 'SALES' });
  await fails(() => credit(c, s, sales), 'NOT_A_RECRUITER');
  const inactive = await recruiter(c, { status: 'Inactive' });
  await fails(() => credit(c, s, inactive), 'NOT_A_RECRUITER');
  assert.equal((await credit(c, s, inactive, null, { allowInactive: true })).credited, true);
}));

test('recruited_on is the Sri Lanka day, and periods include both ends', rolledBack(async () => {
  const r = await recruiter(c);
  // 20:00 UTC on 31 Jan is 01:30 on 1 Feb in Sri Lanka
  await credit(c, await staff(c, new Date('2027-01-31T20:00:00Z')), r);
  await credit(c, await staff(c, new Date('2027-01-31T10:00:00Z')), r);
  assert.deepEqual((await svc.listRecruits(c, r)).map((x) => x.recruited_on), ['2027-02-01', '2027-01-31']);
  assert.equal((await svc.listRecruits(c, r, '2027-02-01', '2027-02-28')).length, 1);
  assert.equal((await svc.listRecruits(c, r, '2027-01-31', '2027-02-01')).length, 2);
}));

test('switching moves the credit and keeps the date; crediting twice does nothing', rolledBack(async () => {
  const [a, b] = [await recruiter(c), await recruiter(c)];
  const s = await staff(c);
  await credit(c, s, a, '2027-02-03');
  assert.equal((await credit(c, s, b, '2027-02-04')).alreadyCredited, true);
  await svc.switchStaffRecruiter(c, { staff_profile_id: s, new_recruiter_id: b });
  assert.equal((await svc.listRecruits(c, a)).length, 0);
  assert.equal((await svc.listRecruits(c, b))[0].recruited_on, '2027-02-03');
}));

test('deleting the staff member deletes the recruitment record', rolledBack(async () => {
  const r = await recruiter(c);
  const s = await staff(c);
  await credit(c, s, r);
  await c.query('DELETE FROM staff_profiles WHERE staff_profile_id = $1', [s]);
  assert.equal((await svc.listRecruits(c, r)).length, 0);
}));

test('naming an older recruit takes one off the unnamed total, never below 0', rolledBack(async () => {
  const r = await recruiter(c, { legacy: 1 });
  const legacy = async () => (await c.query('SELECT legacy_recruited_count n FROM internal_staff WHERE id = $1', [r])).rows[0].n;
  await credit(c, await staff(c), r, '2026-10-01');
  assert.equal(await legacy(), 1);
  await credit(c, await staff(c), r, '2026-09-30');
  assert.equal(await legacy(), 0);
  await credit(c, await staff(c), r, '2026-09-29');
  assert.equal(await legacy(), 0);
}));

test('pay modes, pay start date and month boundaries', rolledBack(async () => {
  const r = await recruiter(c);
  for (const day of ['2027-01-31', '2027-02-01', '2027-02-28', '2027-03-01']) await credit(c, await staff(c), r, day);
  await credit(c, await staff(c), r, '2026-12-15');
  const sheet = await sheetFor(c, r);
  const recruits = await svc.listSheetRecruits(c, sheet);
  assert.deepEqual(recruits.map((x) => x.recruited_on), ['2027-02-28', '2027-02-01']);
  assert.equal((await svc.listSheetRecruits(c, { ...sheet, month: '2026-12' })).length, 0); // before the pay start
  await svc.setRecruitCommissions(c, sheet, recruits.map((x) => ({ id: x.id, amount: 1500 })));
  await c.query(`INSERT INTO internal_staff_goals (staff_id, goal_type, target_count, reward_amount) VALUES ($1, 'RECRUITMENT_COUNT', 2, 10000)`, [r]);
  const pay = (mode) => svc.resolveRecruitmentPay(c, sheet, mode);
  assert.deepEqual(await pay('NONE'), { commission: 0, goal: 0 });
  assert.deepEqual(await pay('PER_RECRUIT'), { commission: 3000, goal: 0 });
  assert.deepEqual(await pay('GOAL'), { commission: 0, goal: 10000 });
  assert.deepEqual(await pay('BOTH'), { commission: 3000, goal: 10000 });
  await c.query('UPDATE internal_staff_goals SET target_count = 3 WHERE staff_id = $1', [r]);
  assert.deepEqual(await pay('GOAL'), { commission: 0, goal: 0 });
}));

test('salary sheet: save, finalize, switch, reopen', async () => {
  const [a, b] = [await recruiter(db), await recruiter(db)];
  const s = await staff(db);
  await credit(db, s, a, '2027-02-10');
  const [sa, sb] = [await sheetFor(db, a), await sheetFor(db, b)];
  const id = (await call(salary.getSheetRecruits, { params: { id: sa.id } })).body.recruits[0].id;
  const saved = await call(salary.updateDraftSheet, {
    params: { id: sa.id }, body: { recruitment_pay_mode: 'PER_RECRUIT', recruitment_commissions: [{ id, amount: 2000 }] },
  });
  assert.equal(Number(saved.body.sheet.net_payable), 52000);
  // leaving recruitment out of a save must not drop it
  assert.equal(Number((await call(salary.updateDraftSheet, { params: { id: sa.id }, body: {} })).body.sheet.net_payable), 52000);
  assert.equal(Number((await call(salary.previewSheet, { params: { id: sa.id } })).body.preview.recruitment_commission_amount), 2000);

  const done = await call(salary.finalizeSheet, { params: { id: sa.id } });
  assert.equal(done.code, 200);
  const txn = (await db.query('SELECT amount::float a FROM transactions WHERE transaction_id = $1', [done.body.sheet.transaction_id])).rows;
  assert.deepEqual(txn, [{ a: 52000 }]);

  // the credit moves, but the new recruiter is not paid for it
  await svc.switchStaffRecruiter(db, { staff_profile_id: s, new_recruiter_id: b });
  assert.equal((await svc.listRecruits(db, b)).length, 1);
  assert.equal((await svc.listSheetRecruits(db, sb)).length, 0);
  assert.equal((await call(salary.getSheetRecruits, { params: { id: sa.id } })).body.recruits.length, 1);

  // reopening frees it: now it is the new recruiter's to be paid for, and only theirs
  assert.equal((await call(salary.reopenSheet, { params: { id: sa.id } })).code, 200);
  assert.equal((await svc.listSheetRecruits(db, sb)).length, 1);
  const again = await call(salary.finalizeSheet, { params: { id: sa.id } });
  assert.equal(Number(again.body.sheet.net_payable), 50000);
});

test('adding staff directly: no recruiter saves nothing, with one saves everything', async () => {
  const r = await recruiter(db);
  const mobile = phone();
  const body = { full_name: `${NAME} Direct`, gender: 'FEMALE', mobile_number: mobile, role: 'CARETAKER', staff_code: `ZZR-D-${process.pid}`, admin_remarks: 'x' };
  const bad = await call(staffCtrl.createStaffProfile, { body });
  assert.equal(bad.code, 400);
  assert.match(bad.body.message, /recruiter/i);
  assert.equal((await db.query('SELECT 1 FROM users WHERE mobile_number = $1', [mobile])).rows.length, 0);
  const ok = await call(staffCtrl.createStaffProfile, { body: { ...body, recruiter_id: r } });
  assert.equal(ok.code, 201, JSON.stringify(ok.body));
  const [row] = await svc.listRecruits(db, r);
  assert.equal(row.staff_profile_id, ok.body.data.staff_profile_id);
  assert.equal(row.source, 'DIRECT');
});

test('accepting an application: recruiter required, existing staff are not credited', async () => {
  const r = await recruiter(db);
  const mobile = phone();
  const apply = async () => (await db.query(
    `INSERT INTO staff_applications (full_name, mobile_number, email, home_address, applied_roles, status) VALUES ($1, $2, '', 'x', ARRAY['CARETAKER']::user_role_enum[], 'PENDING') RETURNING application_id`,
    [`${NAME} Applicant`, mobile])).rows[0].application_id;
  const first = await apply();
  const code = `ZZR-A-${process.pid}`;
  assert.equal((await call(appCtrl.acceptApplication, { body: { application_id: first, custom_staff_id: code } })).code, 400);
  assert.equal((await db.query('SELECT 1 FROM users WHERE mobile_number = $1', [mobile])).rows.length, 0);
  assert.equal((await db.query('SELECT status FROM staff_applications WHERE application_id = $1', [first])).rows[0].status, 'PENDING');
  const ok = await call(appCtrl.acceptApplication, { body: { application_id: first, custom_staff_id: code, recruiter_id: r } });
  assert.equal(ok.code, 200, JSON.stringify(ok.body));
  assert.equal(ok.body.recruiter_credited, true);
  assert.equal((await svc.listRecruits(db, r))[0].source, 'APPLICATION');

  await db.query(`DELETE FROM staff_applications WHERE application_id = $1`, [first]);
  const second = await call(appCtrl.acceptApplication, { body: { application_id: await apply(), custom_staff_id: `${code}-2`, recruiter_id: await recruiter(db) } });
  assert.equal(second.code, 200, JSON.stringify(second.body));
  assert.equal(second.body.recruiter_credited, false);
  assert.equal((await svc.listRecruits(db, r)).length, 1);
});

test('list, profile and detail pages agree', async () => {
  const r = await recruiter(db, { legacy: 7 });
  await credit(db, await staff(db), r, '2027-02-10');
  await credit(db, await staff(db), r, '2027-03-10');
  const query = { from: '2027-02-01', to: '2027-02-28' };
  const pick = (rows) => rows.find((x) => x.id === r);
  assert.equal(pick((await call(recruiterCtrl.listRecruiters, { query })).body.data).recruits, 1);
  assert.equal(pick((await call(recruiterCtrl.listRecruiters, {})).body.data).legacy_recruited_count, 7);
  const list = require('../controllers/internalStaffController').list;
  assert.equal(pick((await call(list, { query })).body.staff).period_recruits, 1);
  assert.equal(pick((await call(list, {})).body.staff).period_recruits, 9);
  assert.equal((await call(salary.getSalesAttribution, { params: { staffId: r }, query })).body.recruits.length, 1);
  assert.equal((await call(salary.getSalesAttribution, { params: { staffId: r }, query: { month: '2027-02' } })).body.recruits.length, 1);
  assert.equal((await call(recruiterCtrl.getRecruiterStaff, { params: { recruiter_id: r } })).body.data.recruits.length, 2);
  assert.equal((await call(recruiterCtrl.listRecruiters, { query: { from: '2027-13-01' } })).code, 400);
});

test('bulk import: recruitments sheet, and the same file twice adds nothing', async () => {
  const r = await recruiter(db, { legacy: 3, status: 'Inactive' });
  const email = (await db.query('SELECT email FROM internal_staff WHERE id = $1', [r])).rows[0].email;
  const s = await staff(db);
  const code = (await db.query('SELECT staff_code FROM staff_profiles WHERE staff_profile_id = $1', [s])).rows[0].staff_code;
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet([
    { staff_code: code, recruiter_email: email, recruited_on: '2026-08-05' },
    { staff_code: 'NOPE-1', recruiter_email: email, recruited_on: '2026-08-05' },
    { staff_code: code, recruiter_email: email, recruited_on: '2099-01-01' },
  ]), 'Recruitments');
  const file = { buffer: XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }), originalname: 'zz-recruit-test.xlsx' };
  const run = async (handler) => {
    const { body } = await call(handler, { file });
    for (let i = 0; i < 100; i += 1) {
      const job = (await call(bulk.getImportJobProgress, { params: { jobId: body.data.job_id } })).body.data;
      if (job.status !== 'running' && job.result) return job.result.results.recruitments.map((x) => x.status);
      if (job.status === 'error' || job.status === 'failed') throw new Error(job.message);
      await new Promise((ok) => setTimeout(ok, 50));
    }
    throw new Error('import job did not finish');
  };
  assert.deepEqual(await run(bulk.previewImport), ['ok', 'error', 'error']);
  assert.deepEqual(await run(bulk.commitImport), ['created', 'error', 'error']);
  assert.deepEqual(await run(bulk.commitImport), ['error', 'error', 'error']);
  assert.deepEqual((await svc.listRecruits(db, r)).map((x) => x.recruited_on), ['2026-08-05']);
  assert.equal((await db.query('SELECT legacy_recruited_count n FROM internal_staff WHERE id = $1', [r])).rows[0].n, 2);
});
