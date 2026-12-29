// A made-up client, staff and booking inside ONE transaction that is always rolled back, plus a way
// to call real controllers in it: db.query and db.pool.connect are pointed at that transaction, and a
// controller's own BEGIN / COMMIT / ROLLBACK become savepoints. Messages and the activity log are
// stubbed, so nothing leaves the machine. LOCAL development database only.

require('dotenv').config({ path: require('path').join(__dirname, '..', '..', '.env') });
const db = require('../../config/db');

if (/amazonaws|rds\./i.test(process.env.DB_HOST || '')) {
  throw new Error('Refusing to run: DB_HOST looks like a real (AWS) database');
}

const logged = [];
const stub = (path, fn) => { const real = require(path); for (const n of Object.keys(real)) if (typeof real[n] === 'function') real[n] = fn; };
stub('../../utils/metaWhatsapp', async () => ({}));
stub('../../utils/sms', async () => ({}));
stub('../../utils/activityLogger', async (entry) => { logged.push(entry); });

const realQuery = db.query;
const realConnect = db.pool.connect;
let c;
let seq = 0;
const PASSWORD = 'test-password';
let passwordHash;

const start = async () => {
  if (!c) c = await realConnect.call(db.pool);
  if (!passwordHash) passwordHash = await require('bcrypt').hash(PASSWORD, 4);
  await c.query('BEGIN');
  logged.length = 0;
  const proxy = {
    query: (text, params) => {
      const sql = typeof text === 'string' ? text.trim().toUpperCase() : '';
      if (sql === 'BEGIN') return c.query('SAVEPOINT ctl');
      if (sql === 'COMMIT') return c.query('RELEASE SAVEPOINT ctl');
      if (sql === 'ROLLBACK') return c.query('ROLLBACK TO SAVEPOINT ctl');
      return c.query(text, params);
    },
    release: () => {},
  };
  db.query = (text, params) => c.query(text, params);
  db.pool.connect = async () => proxy;
  return c;
};
const stop = async () => {
  await c.query('ROLLBACK').catch(() => {});
  db.query = realQuery;
  db.pool.connect = realConnect;
};
const end = async () => { if (c) c.release(); await db.pool.end(); };

const one = async (sql, params) => (await c.query(sql, params)).rows[0];
const all = async (sql, params) => (await c.query(sql, params)).rows;

const user = async (role) => (await one(
  `INSERT INTO users (password_hash, mobile_number, role) VALUES ($1, $2, ARRAY[$3::user_role_enum]) RETURNING user_id`,
  [passwordHash, `0009${process.pid % 1000}${String(1000 + (seq += 1))}`, role])).user_id;

const staff = async (name, extra = {}) => {
  const id = await user('NURSE');
  const row = await one(
    `INSERT INTO staff_profiles (user_id, full_name, staff_code, current_status, can_dual_book, current_earnings)
     VALUES ($1, $2, $3, 'AVAILABLE', $4, 0) RETURNING staff_profile_id`, [id, name, `ZZT-${process.pid}-${seq}`, extra.dual || false]);
  return row.staff_profile_id;
};

/** opts: { status, model, start, end, wallet, rate, shiftRate, staffRate, repeat_days } — live-in, completed, 1–5 Dec by default. */
const world = async (opts = {}) => {
  const o = { status: 'COMPLETED', model: 'LIVE_IN', start: '2026-12-01', end: '2026-12-05', wallet: 0, rate: 4000, shiftRate: 3000, staffRate: 2500, repeat_days: null, ...opts };
  const w = { ...o };
  w.admin = await user('SUPER_ADMIN');
  w.client_id = (await one(
    `INSERT INTO client_profiles (user_id, full_name, wallet_balance) VALUES ($1, 'ZZ Test Client', $2) RETURNING client_profile_id`,
    [await user('CLIENT'), o.wallet])).client_profile_id;
  w.nurse = await staff('ZZ Nurse One');
  w.nurse2 = await staff('ZZ Nurse Two');
  w.patient_id = (await one(`INSERT INTO patient_profiles (client_id, full_name, age) VALUES ($1, 'ZZ Patient', 80) RETURNING patient_id`, [w.client_id])).patient_id;
  w.booking_id = (await one(
    `INSERT INTO bookings (client_id, patient_id, status, service_model, service_type, start_date, actual_end_time, daily_rate, shift_rate, repeat_days, invoicing_mode)
     VALUES ($1, $9, $2, $3::service_model_enum, 'NURSE', $4, $5, $6, $7, $8, 'AUTO') RETURNING booking_id`,
    [w.client_id, o.status, o.model, o.start, o.end ? `${o.end} 14:30:00` : null, o.rate, o.shiftRate, o.repeat_days, w.patient_id])).booking_id;
  if (o.model === 'SHIFT_BASED') {
    w.pattern_id = (await one(
      `INSERT INTO booking_shift_patterns (booking_id, shift_count, effective_from_date, status) VALUES ($1, 2, $2, 'ACTIVE') RETURNING pattern_id`, [w.booking_id, o.start])).pattern_id;
    w.slots = (await all(
      `INSERT INTO booking_shift_slots (pattern_id, shift_number, start_time, duration_hours, label)
       VALUES ($1, 1, '07:00', 12, 'Day'), ($1, 2, '19:00', 12, 'Night') RETURNING shift_slot_id`, [w.pattern_id])).map((r) => r.shift_slot_id);
  }
  w.assignment_id = (await one(
    `INSERT INTO booking_staff_assignments (booking_id, staff_profile_id, shift_slot_id, daily_rate, service_start_date, service_end_date, status)
     VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING assignment_id`,
    [w.booking_id, w.nurse, w.slots?.[0] || null, o.staffRate, o.start, o.end, o.end ? 'COMPLETED' : 'ACTIVE'])).assignment_id;
  return w;
};

const call = async (handler, w, { params = {}, body = {}, query = {}, user_id, role = ['SUPER_ADMIN'] } = {}) => {
  const out = { code: 200 };
  const res = { status(code) { out.code = code; return this; }, json(b) { out.body = b; return this; } };
  await handler({ user: { user_id: user_id || w.admin, role }, params: { booking_id: w.booking_id, ...params }, body, query, headers: {} }, res);
  return out;
};

const owes = async (booking_id) => {
  const { getBookingFinancialTotals } = require('../../services/bookingSettlement');
  const t = await getBookingFinancialTotals(c, booking_id);
  return Math.round((t.total_invoiced - t.total_paid) * 100) / 100;
};
const wallet = async (w) => Number((await one(`SELECT wallet_balance FROM client_profiles WHERE client_profile_id = $1`, [w.client_id])).wallet_balance);
const earned = async (staffId) => Number((await one(`SELECT current_earnings FROM staff_profiles WHERE staff_profile_id = $1`, [staffId])).current_earnings);
const booking = (w) => one(`SELECT *, start_date::text AS start_date, actual_end_time::text AS actual_end_time FROM bookings WHERE booking_id = $1`, [w.booking_id]);

module.exports = { db, start, stop, end, one, all, world, staff, call, owes, wallet, earned, booking, logged, PASSWORD, getClient: () => c };
