/**
 * STAFF RECRUITMENTS
 *
 * Recruiters are internal_staff with the RECRUITER role. Every new caregiver (staff_profiles row) has
 * exactly one current recruiter, and every count (reports, internal staff pages, salary) reads the
 * current rows of staff_recruiter_assignments:
 *   - is_current      → the recruiter who holds the credit. Switching moves the credit.
 *   - is_origin       → the first recruiter, kept for the history only.
 *   - recruited_on    → the Sri Lanka day the staff member was added. Never moves on a switch.
 *   - settled_sheet_id→ the finalized salary sheet that covered this recruit. Copied on a switch, so
 *                       a recruit is never paid twice.
 *
 * internal_staff.legacy_recruited_count = older recruits counted before records existed. They have no
 * names or dates, so they only show under "All time" and never in pay.
 * (internal_staff.staff_recruited_count is no longer read or written.)
 */

// Recruits added before this day are never paid through a salary sheet.
const RECRUITMENT_PAY_START = '2027-01-01';
// Importing a named recruit older than this takes one off the recruiter's legacy count.
const RECORDS_START = '2026-10-01';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

class RecruiterError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'RecruiterError';
    this.code = code; // e.g. 'INVALID_ID', 'RECRUITER_NOT_FOUND', 'STAFF_NOT_FOUND', 'NO_CURRENT', 'SAME_RECRUITER'
  }
}

const isUuid = (v) => typeof v === 'string' && UUID_RE.test(v);

/** Throws unless recruiter_id is an internal staff member who can be credited. */
async function assertRecruiter(executor, recruiter_id, { allowInactive = false } = {}) {
  if (!recruiter_id) throw new RecruiterError('RECRUITER_REQUIRED', 'Select a recruiter');
  if (!isUuid(recruiter_id)) throw new RecruiterError('INVALID_ID', 'Invalid recruiter ID format');
  const { rows } = await executor.query(
    `SELECT id, full_name, COALESCE(status, 'Active') AS status,
            EXISTS (SELECT 1 FROM internal_staff_roles r WHERE r.staff_id = s.id AND r.role::text = 'RECRUITER') AS is_recruiter
     FROM internal_staff s WHERE id = $1`,
    [recruiter_id]
  );
  if (!rows.length) throw new RecruiterError('RECRUITER_NOT_FOUND', 'Recruiter not found');
  if (!rows[0].is_recruiter) throw new RecruiterError('NOT_A_RECRUITER', `${rows[0].full_name} does not have the Recruiter role`);
  if (!allowInactive && rows[0].status === 'Inactive') throw new RecruiterError('NOT_A_RECRUITER', `${rows[0].full_name} is inactive`);
  return rows[0];
}

// How the staff member (alias sp) joined. Stored when they are credited.
const SOURCE_SQL = `CASE
  WHEN sp.import_batch_id IS NOT NULL THEN 'IMPORT'
  WHEN EXISTS (SELECT 1 FROM staff_applications ap JOIN users u ON u.mobile_number = ap.mobile_number
                WHERE u.user_id = sp.user_id AND ap.status = 'ACCEPTED') THEN 'APPLICATION'
  ELSE 'DIRECT' END`;

/**
 * Credit a recruiter for a staff member. Does nothing if they already have one.
 * recruited_on (YYYY-MM-DD) defaults to the day the staff profile was created.
 *
 * @returns {Promise<{credited: boolean, alreadyCredited?: boolean, assignment?: object}>}
 */
async function creditRecruiterForStaff(executor, { staff_profile_id, recruiter_id, assigned_by, recruited_on = null, allowInactive = false }) {
  if (!isUuid(staff_profile_id)) throw new RecruiterError('INVALID_ID', 'Invalid staff ID format');
  const recruiter = await assertRecruiter(executor, recruiter_id, { allowInactive });

  const existing = await executor.query(
    `SELECT id, recruiter_id FROM staff_recruiter_assignments WHERE staff_profile_id = $1 AND is_current`,
    [staff_profile_id]
  );
  if (existing.rows.length) return { credited: false, alreadyCredited: true, current: existing.rows[0] };

  const inserted = await executor.query(
    `INSERT INTO staff_recruiter_assignments
       (staff_profile_id, recruiter_id, is_current, is_origin, action, assigned_by, recruited_on, source)
     SELECT sp.staff_profile_id, $2, true, true, 'CREDITED', $3,
            COALESCE($4::date, (sp.created_at AT TIME ZONE 'Asia/Colombo')::date), ${SOURCE_SQL}
     FROM staff_profiles sp WHERE sp.staff_profile_id = $1
     RETURNING id, staff_profile_id, recruiter_id, is_current, is_origin, action, assigned_at, recruited_on::text AS recruited_on, source`,
    [staff_profile_id, recruiter_id, assigned_by || null, recruited_on]
  );
  if (!inserted.rows.length) throw new RecruiterError('STAFF_NOT_FOUND', 'Staff profile not found');

  // This older recruit was already in the unnamed total; now they have a record of their own.
  if (inserted.rows[0].recruited_on < RECORDS_START) {
    await executor.query(
      `UPDATE internal_staff SET legacy_recruited_count = GREATEST(legacy_recruited_count - 1, 0) WHERE id = $1`,
      [recruiter_id]
    );
  }
  return { credited: true, assignment: inserted.rows[0], recruiter_name: recruiter.full_name };
}

/**
 * Change a staff member's recruiter. The credit moves to the new recruiter, keeping its date and, if
 * the recruit was already on a finalized salary sheet, that sheet.
 *
 * @returns {Promise<{switched: boolean, from: string, to: string, assignment: object}>}
 */
async function switchStaffRecruiter(executor, { staff_profile_id, new_recruiter_id, assigned_by, switch_reason }) {
  if (!isUuid(staff_profile_id) || !isUuid(new_recruiter_id)) {
    throw new RecruiterError('INVALID_ID', 'Invalid staff or recruiter ID format');
  }

  const recruiter = await assertRecruiter(executor, new_recruiter_id);

  const currentRes = await executor.query(
    `SELECT id, recruiter_id, recruited_on::text AS recruited_on, source, settled_sheet_id
     FROM staff_recruiter_assignments WHERE staff_profile_id = $1 AND is_current = true FOR UPDATE`,
    [staff_profile_id]
  );
  if (currentRes.rows.length === 0) {
    throw new RecruiterError('NO_CURRENT', 'This staff member has no credited recruiter yet. Credit one first.');
  }

  const current = currentRes.rows[0];
  if (current.recruiter_id === new_recruiter_id) {
    throw new RecruiterError('SAME_RECRUITER', 'That recruiter is already associated with this staff member');
  }

  // Demote the existing current pointer first (partial unique index allows only one).
  await executor.query(
    `UPDATE staff_recruiter_assignments SET is_current = false WHERE id = $1`,
    [current.id]
  );

  const insertRes = await executor.query(
    `INSERT INTO staff_recruiter_assignments
       (staff_profile_id, recruiter_id, is_current, is_origin, action, switch_reason, assigned_by,
        recruited_on, source, settled_sheet_id)
     VALUES ($1, $2, true, false, 'SWITCHED', $3, $4, $5, $6, $7)
     RETURNING id, staff_profile_id, recruiter_id, is_current, is_origin, action, switch_reason, assigned_at`,
    [staff_profile_id, new_recruiter_id, switch_reason || null, assigned_by || null,
      current.recruited_on, current.source, current.settled_sheet_id]
  );

  return {
    switched: true,
    from: current.recruiter_id,
    to: new_recruiter_id,
    assignment: insertRes.rows[0],
    recruiter_name: recruiter.full_name,
  };
}

/**
 * Get the current + origin recruiter and full assignment history for a staff member.
 */
async function getStaffRecruiter(executor, staff_profile_id) {
  if (!isUuid(staff_profile_id)) {
    throw new RecruiterError('INVALID_ID', 'Invalid staff ID format');
  }

  const historyRes = await executor.query(
    `SELECT sra.id, sra.recruiter_id, ist.full_name AS recruiter_name, ist.role AS recruiter_role,
            sra.is_current, sra.is_origin, sra.action, sra.switch_reason,
            sra.assigned_by, sra.assigned_at
     FROM staff_recruiter_assignments sra
     JOIN internal_staff ist ON sra.recruiter_id = ist.id
     WHERE sra.staff_profile_id = $1
     ORDER BY sra.assigned_at ASC`,
    [staff_profile_id]
  );

  const rows = historyRes.rows;
  return {
    current: rows.find((r) => r.is_current) || null,
    origin: rows.find((r) => r.is_origin) || null,
    history: rows,
  };
}

// One row per recruit, for the recruiter holding the credit. `where` uses alias sra.
const recruitRowsSql = (where) => `
  SELECT sra.id, sra.staff_profile_id, sp.full_name AS staff_name, sp.staff_code, sp.designation,
         sra.recruited_on::text AS recruited_on, sra.source, sra.commission_amount::float AS commission_amount,
         sra.recruited_on >= '${RECRUITMENT_PAY_START}'::date AS pay_eligible,
         EXISTS (SELECT 1 FROM booking_staff_assignments bsa
                  WHERE bsa.staff_profile_id = sra.staff_profile_id AND bsa.status::text NOT IN ('CANCELLED', 'SCHEDULED')) AS has_worked
    FROM staff_recruiter_assignments sra
    JOIN staff_profiles sp ON sp.staff_profile_id = sra.staff_profile_id
   WHERE ${where}
   ORDER BY sra.recruited_on DESC, sp.full_name`;

// from / to are inclusive days; either may be null.
const PERIOD_SQL = `sra.is_current AND ($2::date IS NULL OR sra.recruited_on >= $2::date) AND ($3::date IS NULL OR sra.recruited_on <= $3::date)`;
async function listRecruits(executor, recruiterId, from = null, to = null) {
  return (await executor.query(recruitRowsSql(`sra.recruiter_id = $1 AND ${PERIOD_SQL}`), [recruiterId, from, to])).rows;
}

// ── Salary ──────────────────────────────────────────────────────────────
// A draft covers the month's recruits that no other sheet has settled. A finalized sheet shows the
// recruits it settled, even if they have a different recruiter now.
const SHEET_RECRUITS = `sra.recruiter_id = $1 AND sra.is_current AND sra.settled_sheet_id IS NULL
  AND sra.recruited_on >= '${RECRUITMENT_PAY_START}'::date
  AND sra.recruited_on >= ($2 || '-01')::date AND sra.recruited_on < (($2 || '-01')::date + INTERVAL '1 month')`;

async function listSheetRecruits(executor, sheet) {
  if (sheet.status === 'DRAFT') {
    return (await executor.query(recruitRowsSql(SHEET_RECRUITS), [sheet.staff_id, sheet.month])).rows;
  }
  const { rows } = await executor.query(
    recruitRowsSql(`sra.settled_sheet_id = $2 AND sra.recruiter_id = $1
      AND NOT EXISTS (SELECT 1 FROM staff_recruiter_assignments e WHERE e.staff_profile_id = sra.staff_profile_id
                       AND e.recruiter_id = sra.recruiter_id AND e.settled_sheet_id = sra.settled_sheet_id AND e.assigned_at < sra.assigned_at)`),
    [sheet.staff_id, sheet.id]
  );
  return rows;
}

async function setRecruitCommissions(executor, sheet, items) {
  for (const { id, amount } of items) {
    if (!isUuid(id)) continue;
    await executor.query(
      `UPDATE staff_recruiter_assignments sra SET commission_amount = $4 WHERE sra.id = $3 AND ${SHEET_RECRUITS}`,
      [sheet.staff_id, sheet.month, id, Math.max(0, Math.round((parseFloat(amount) || 0) * 100) / 100)]
    );
  }
}

async function findRecruitmentGoal(executor, staffId, month) {
  const { rows } = await executor.query(
    `SELECT id, month, target_count, reward_amount::float AS reward_amount FROM internal_staff_goals
     WHERE staff_id = $1 AND status = 'ACTIVE' AND goal_type = 'RECRUITMENT_COUNT' AND (month = $2 OR month IS NULL)
     ORDER BY month NULLS LAST, created_at DESC LIMIT 1`,
    [staffId, month]
  );
  return rows[0] || null;
}

/** Recruitment pay for a DRAFT sheet: { commission, goal }. Always worked out from the records. */
async function resolveRecruitmentPay(executor, sheet, mode) {
  const out = { commission: 0, goal: 0 };
  if (!mode || mode === 'NONE') return out;
  const recruits = await listSheetRecruits(executor, { ...sheet, status: 'DRAFT' });
  if (mode !== 'GOAL') out.commission = Math.round(recruits.reduce((s, r) => s + r.commission_amount, 0) * 100) / 100;
  if (mode !== 'PER_RECRUIT') {
    const goal = await findRecruitmentGoal(executor, sheet.staff_id, sheet.month);
    if (goal && recruits.length >= goal.target_count) out.goal = goal.reward_amount;
  }
  return out;
}

/** Finalize: mark the month's recruits as covered by this sheet. */
const settleRecruits = (executor, sheet) => executor.query(
  `UPDATE staff_recruiter_assignments sra SET settled_sheet_id = $3 WHERE ${SHEET_RECRUITS}`,
  [sheet.staff_id, sheet.month, sheet.id]
);
/** Reopen: free them again. */
const unsettleRecruits = (executor, sheetId) => executor.query(
  `UPDATE staff_recruiter_assignments SET settled_sheet_id = NULL WHERE settled_sheet_id = $1`, [sheetId]
);

module.exports = {
  RECRUITMENT_PAY_START,
  RecruiterError,
  SOURCE_SQL,
  assertRecruiter,
  creditRecruiterForStaff,
  switchStaffRecruiter,
  getStaffRecruiter,
  listRecruits,
  listSheetRecruits,
  setRecruitCommissions,
  findRecruitmentGoal,
  resolveRecruitmentPay,
  settleRecruits,
  unsettleRecruits,
};
