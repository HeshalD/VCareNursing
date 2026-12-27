const db = require('../config/db');
const { logActivity } = require('../utils/activityLogger');
const {
  RecruiterError,
  creditRecruiterForStaff,
  switchStaffRecruiter,
  getStaffRecruiter,
  listRecruits,
} = require('../services/recruiterService');

function extractActorRole(role) {
  const raw = Array.isArray(role) ? role[0] : role;
  return typeof raw === 'string' ? raw.replace(/\{|\}/g, '').split(',')[0].trim() : String(raw);
}

// Map service-layer error codes to HTTP statuses.
const ERROR_STATUS = {
  INVALID_ID: 400,
  RECRUITER_NOT_FOUND: 404,
  STAFF_NOT_FOUND: 404,
  NO_CURRENT: 400,
  SAME_RECRUITER: 400,
  RECRUITER_REQUIRED: 400,
  NOT_A_RECRUITER: 400,
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const badDay = (v) => v && (!DATE_RE.test(v) || Number.isNaN(Date.parse(v)));

/**
 * GET /api/recruiters?from=&to=
 * Everyone with the Recruiter role (or with recruits on record), with their recruits in the period.
 * legacy_recruited_count is separate: undated recruits that only belong in "All time".
 */
exports.listRecruiters = async (req, res) => {
  const { from, to } = req.query;
  if (badDay(from) || badDay(to)) return res.status(400).json({ status: 'error', message: 'Dates must be in YYYY-MM-DD format' });
  try {
    const result = await db.query(
      `SELECT s.id, s.full_name, s.role, s.email, s.phone, COALESCE(s.status, 'Active') AS status,
              s.legacy_recruited_count, COALESCE(c.recruits, 0) AS recruits, COALESCE(c.worked, 0) AS worked
       FROM internal_staff s
       LEFT JOIN (
         SELECT sra.recruiter_id, COUNT(*)::int AS recruits,
                COUNT(*) FILTER (WHERE EXISTS (SELECT 1 FROM booking_staff_assignments b
                  WHERE b.staff_profile_id = sra.staff_profile_id AND b.status::text NOT IN ('CANCELLED', 'SCHEDULED')))::int AS worked
         FROM staff_recruiter_assignments sra
         WHERE sra.is_current AND ($1::date IS NULL OR sra.recruited_on >= $1::date)
           AND ($2::date IS NULL OR sra.recruited_on <= $2::date)
         GROUP BY sra.recruiter_id
       ) c ON c.recruiter_id = s.id
       WHERE EXISTS (SELECT 1 FROM internal_staff_roles r WHERE r.staff_id = s.id AND r.role::text = 'RECRUITER')
          OR s.legacy_recruited_count > 0
          OR EXISTS (SELECT 1 FROM staff_recruiter_assignments a WHERE a.recruiter_id = s.id AND a.is_current)
       ORDER BY recruits DESC, s.full_name`,
      [from || null, to || null]
    );
    res.json({ status: 'success', count: result.rows.length, data: result.rows });
  } catch (err) {
    console.error('listRecruiters error:', err);
    res.status(500).json({ status: 'error', message: 'Failed to list recruiters' });
  }
};

/** GET /api/recruiters/options: names for the recruiter dropdowns. Active recruiters only. */
exports.listRecruiterOptions = async (req, res) => {
  try {
    const result = await db.query(
      `SELECT s.id, s.full_name FROM internal_staff s
       WHERE COALESCE(s.status, 'Active') <> 'Inactive'
         AND EXISTS (SELECT 1 FROM internal_staff_roles r WHERE r.staff_id = s.id AND r.role::text = 'RECRUITER')
       ORDER BY s.full_name`
    );
    res.json({ status: 'success', data: result.rows });
  } catch (err) {
    console.error('listRecruiterOptions error:', err);
    res.status(500).json({ status: 'error', message: 'Failed to list recruiters' });
  }
};

/** GET /api/recruiters/:recruiter_id/staff: one recruiter and every recruit they hold the credit for. */
exports.getRecruiterStaff = async (req, res) => {
  const { recruiter_id } = req.params;
  if (!UUID_RE.test(recruiter_id)) {
    return res.status(400).json({ status: 'error', message: 'Invalid recruiter ID format' });
  }
  try {
    const recruiterRes = await db.query(
      `SELECT id, full_name, role, email, phone, COALESCE(status, 'Active') AS status, joined_date, legacy_recruited_count
       FROM internal_staff WHERE id = $1`,
      [recruiter_id]
    );
    if (!recruiterRes.rows.length) return res.status(404).json({ status: 'error', message: 'Recruiter not found' });
    const recruits = (await listRecruits(db, recruiter_id)).map(({ commission_amount, pay_eligible, ...r }) => r); // pay is salary-only
    res.json({ status: 'success', data: { recruiter: recruiterRes.rows[0], recruits } });
  } catch (err) {
    console.error('getRecruiterStaff error:', err);
    res.status(500).json({ status: 'error', message: 'Failed to fetch recruiter staff' });
  }
};

/**
 * GET /api/recruiters/staff/:staff_profile_id
 * Current + origin recruiter and full history for one staff member.
 */
exports.getStaffRecruiterHandler = async (req, res) => {
  const { staff_profile_id } = req.params;
  try {
    const data = await getStaffRecruiter(db, staff_profile_id);
    res.json({
      status: 'success',
      data,
    });
  } catch (err) {
    if (err instanceof RecruiterError) {
      return res.status(ERROR_STATUS[err.code] || 400).json({ status: 'error', message: err.message });
    }
    console.error('getStaffRecruiterHandler error:', err);
    res.status(500).json({ status: 'error', message: 'Failed to fetch staff recruiter' });
  }
};

/**
 * POST /api/recruiters/staff/:staff_profile_id/credit
 * Credit a recruiter for a staff hire (initial assignment).
 * @body { recruiter_id }
 */
exports.creditHandler = async (req, res) => {
  const { staff_profile_id } = req.params;
  const { recruiter_id } = req.body;
  const assigned_by = req.user?.user_id;

  const client = await db.pool.connect();
  try {
    await client.query('BEGIN');
    const result = await creditRecruiterForStaff(client, { staff_profile_id, recruiter_id, assigned_by });
    await client.query('COMMIT');

    if (!result.credited && result.alreadyCredited) {
      return res.status(409).json({
        status: 'error',
        message: 'This staff member already has a recruiter. Use switch to change them.',
      });
    }

    logActivity({
      actorUserId: assigned_by,
      actorRole: extractActorRole(req.user?.role),
      actionType: 'RECRUITER_CREDITED',
      entityType: 'staff_profile',
      entityId: String(staff_profile_id),
      details: { staff_profile_id, recruiter_id },
    }).catch((e) => console.error('[Recruiter] activity log error:', e.message));

    res.status(201).json({
      status: 'success',
      message: `${result.recruiter_name} credited with this hire`,
      data: result.assignment,
    });
  } catch (err) {
    await client.query('ROLLBACK');
    if (err instanceof RecruiterError) {
      return res.status(ERROR_STATUS[err.code] || 400).json({ status: 'error', message: err.message });
    }
    console.error('creditHandler error:', err);
    res.status(500).json({ status: 'error', message: 'Failed to credit recruiter' });
  } finally {
    client.release();
  }
};

/**
 * PUT /api/recruiters/staff/:staff_profile_id/switch
 * Change a staff member's recruiter. The credit moves with it.
 * @body { recruiter_id, switch_reason (optional) }
 */
exports.switchHandler = async (req, res) => {
  const { staff_profile_id } = req.params;
  const { recruiter_id, switch_reason } = req.body;
  const assigned_by = req.user?.user_id;

  const client = await db.pool.connect();
  try {
    await client.query('BEGIN');
    const result = await switchStaffRecruiter(client, {
      staff_profile_id,
      new_recruiter_id: recruiter_id,
      assigned_by,
      switch_reason,
    });
    await client.query('COMMIT');

    logActivity({
      actorUserId: assigned_by,
      actorRole: extractActorRole(req.user?.role),
      actionType: 'RECRUITER_SWITCHED',
      entityType: 'staff_profile',
      entityId: String(staff_profile_id),
      details: { staff_profile_id, from: result.from, to: result.to, switch_reason: switch_reason || null },
    }).catch((e) => console.error('[Recruiter] activity log error:', e.message));

    res.json({
      status: 'success',
      message: `This recruit is now credited to ${result.recruiter_name}`,
      data: result.assignment,
    });
  } catch (err) {
    await client.query('ROLLBACK');
    if (err instanceof RecruiterError) {
      return res.status(ERROR_STATUS[err.code] || 400).json({ status: 'error', message: err.message });
    }
    console.error('switchHandler error:', err);
    res.status(500).json({ status: 'error', message: 'Failed to switch recruiter' });
  } finally {
    client.release();
  }
};
