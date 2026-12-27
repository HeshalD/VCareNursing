const db = require('../config/db');
const bcrypt = require('bcryptjs');
const { logActivity } = require('../utils/activityLogger');
const { toE164, isValidPhone } = require('../utils/phone');
const { invalidatePermissionCache } = require('../middleware/authMiddleware');
const { REG_FEE_DATES } = require('../services/regFeeDates');

const LOGIN_ROLES = new Set(['COORDINATOR', 'ACCOUNTS', 'SALES', 'SUPER_ADMIN', 'CUSTOM_ROLE', 'RECRUITER']);
const SELECTABLE = 's.id, s.user_id, s.full_name, s.role, s.email, s.phone, s.base_salary, s.joined_date, s.status, s.address, s.total_sales_amount, s.bookings_brought_count, s.registrations_brought_count, s.registrations_total_amount, s.custom_role_id, s.epf_applicable, s.etf_applicable, s.created_at, s.updated_at';

// A staff member can hold multiple roles. `roles` (the source of truth) lives in
// internal_staff_roles; internal_staff.role/custom_role_id mirror the first role
// in that set as a "primary" role for legacy display (salesperson/recruiter list
// columns, activity log labels, etc).
const ROLES_SUBQUERY = `
  COALESCE(
    (SELECT json_agg(json_build_object('role', isr.role, 'custom_role_id', isr.custom_role_id, 'custom_role_name', cr.name) ORDER BY isr.created_at)
     FROM internal_staff_roles isr
     LEFT JOIN custom_roles cr ON cr.id = isr.custom_role_id
     WHERE isr.staff_id = s.id),
    '[]'::json
  ) AS roles
`;

// Normalizes the `roles` array from the request body: dedupes, uppercases role
// codes, and strips custom_role_id from non-CUSTOM_ROLE entries.
function normalizeRoles(input) {
  if (!Array.isArray(input)) return [];
  const seen = new Set();
  const out = [];
  for (const item of input) {
    if (!item) continue;
    const role = String(item.role || '').trim().toUpperCase();
    if (!role) continue;
    const custom_role_id = role === 'CUSTOM_ROLE' ? (item.custom_role_id || null) : null;
    const key = role === 'CUSTOM_ROLE' ? `CUSTOM_ROLE:${custom_role_id}` : role;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ role, custom_role_id });
  }
  return out;
}

function validateRoles(roles) {
  if (roles.length === 0) return 'Select at least one role';
  if (roles.some((r) => r.role === 'CUSTOM_ROLE' && !r.custom_role_id)) {
    return 'Select a custom role for each Custom Role entry';
  }
  return null;
}

async function replaceStaffRoles(client, staffId, roles) {
  await client.query('DELETE FROM internal_staff_roles WHERE staff_id = $1', [staffId]);
  for (const r of roles) {
    await client.query(
      'INSERT INTO internal_staff_roles (staff_id, role, custom_role_id) VALUES ($1, $2, $3)',
      [staffId, r.role, r.custom_role_id]
    );
  }
}

// Sales-column figures for the optional ?from&to period, plus the counts the
// list row and delete dialog show.
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const LIST_EXTRAS = `
  (SELECT COUNT(*)::int FROM staff_devices d WHERE d.user_id = s.user_id AND d.status <> 'REVOKED') AS device_count,
  (SELECT COUNT(*)::int FROM internal_staff_salary_sheets x WHERE x.staff_id = s.id) AS sheet_count,
  (SELECT COUNT(*)::int FROM internal_staff_advances x WHERE x.staff_id = s.id) AS advance_count,
  (SELECT COUNT(*)::int FROM client_salesperson_assignments csa JOIN ${REG_FEE_DATES} rf ON rf.client_id = csa.client_id
    WHERE csa.salesperson_id = s.id AND csa.is_current = true
      AND ($1::date IS NULL OR rf.reg_fee_date >= $1::date) AND ($2::date IS NULL OR rf.reg_fee_date < $2::date + 1)) AS period_registrations,
  (SELECT COALESCE(SUM(csa.credited_amount), 0) FROM client_salesperson_assignments csa JOIN ${REG_FEE_DATES} rf ON rf.client_id = csa.client_id
    WHERE csa.salesperson_id = s.id AND csa.is_current = true
      AND ($1::date IS NULL OR rf.reg_fee_date >= $1::date) AND ($2::date IS NULL OR rf.reg_fee_date < $2::date + 1)) AS period_registrations_amount,
  (SELECT COUNT(*)::int FROM booking_salesperson_assignments b
    WHERE b.salesperson_id = s.id AND b.is_current = true
      AND ($1::date IS NULL OR b.assigned_at >= $1::date) AND ($2::date IS NULL OR b.assigned_at < $2::date + 1)) AS period_bookings,
  (SELECT COALESCE(SUM(b.credited_amount), 0) FROM booking_salesperson_assignments b
    WHERE b.salesperson_id = s.id AND b.is_current = true
      AND ($1::date IS NULL OR b.assigned_at >= $1::date) AND ($2::date IS NULL OR b.assigned_at < $2::date + 1)) AS period_bookings_amount,
  s.legacy_recruited_count,
  (SELECT COUNT(*)::int FROM staff_recruiter_assignments a WHERE a.recruiter_id = s.id AND a.is_current) AS recruit_count,
  (SELECT COUNT(*)::int FROM staff_recruiter_assignments a WHERE a.recruiter_id = s.id AND a.is_current
      AND ($1::date IS NULL OR a.recruited_on >= $1::date) AND ($2::date IS NULL OR a.recruited_on <= $2::date))
    + CASE WHEN $1::date IS NULL AND $2::date IS NULL THEN s.legacy_recruited_count ELSE 0 END AS period_recruits
`;

exports.list = async (req, res) => {
  const day = (v) => (DATE_RE.test(v || '') ? v : null);
  try {
    const result = await db.query(
      `SELECT ${SELECTABLE}, ${ROLES_SUBQUERY}, ${LIST_EXTRAS} FROM internal_staff s ORDER BY s.full_name`,
      [day(req.query.from), day(req.query.to)]
    );
    res.json({ staff: result.rows });
  } catch (err) {
    console.error('internalStaff.list error:', err);
    res.status(500).json({ message: 'Internal server error' });
  }
};

exports.getOne = async (req, res) => {
  const { id } = req.params;
  try {
    const result = await db.query(
      `SELECT ${SELECTABLE}, ${ROLES_SUBQUERY} FROM internal_staff s WHERE s.id = $1`,
      [id]
    );
    if (!result.rows.length) {
      return res.status(404).json({ message: 'Staff member not found' });
    }
    res.json({ staff: result.rows[0] });
  } catch (err) {
    console.error('internalStaff.getOne error:', err);
    res.status(500).json({ message: 'Internal server error' });
  }
};

exports.create = async (req, res) => {
  const { full_name, email, base_salary, joined_date, status, address, password } = req.body;
  const rawPhone = req.body.phone;
  const roles = normalizeRoles(req.body.roles);

  if (!full_name?.trim() || !email?.trim()) {
    return res.status(400).json({ message: 'full_name, email, and at least one role are required' });
  }
  const rolesError = validateRoles(roles);
  if (rolesError) {
    return res.status(400).json({ message: rolesError });
  }

  const needsLogin = roles.some((r) => LOGIN_ROLES.has(r.role));
  if (needsLogin) {
    if (!rawPhone?.trim()) return res.status(400).json({ message: 'Phone is required for this role (used as login mobile number)' });
    if (!password?.trim()) return res.status(400).json({ message: 'Password is required for this role' });
  }
  if (rawPhone?.trim() && !isValidPhone(rawPhone)) {
    return res.status(400).json({ message: 'Enter a valid phone number.' });
  }
  const phone = rawPhone?.trim() ? toE164(rawPhone) : null;

  const primary = roles[0];
  const userRoleArray = [...new Set(roles.map((r) => r.role))];

  const client = await db.pool.connect();
  try {
    await client.query('BEGIN');

    let userId = null;
    if (needsLogin) {
      const hash = await bcrypt.hash(password.trim(), 10);
      const userResult = await client.query(
        `INSERT INTO users (mobile_number, password_hash, email, role, is_active)
         VALUES ($1, $2, $3, $4::user_role_enum[], true)
         RETURNING user_id`,
        [phone, hash, email.trim(), userRoleArray]
      );
      userId = userResult.rows[0].user_id;
    }

    const inserted = await client.query(
      `INSERT INTO internal_staff (full_name, role, email, phone, base_salary, joined_date, status, address, user_id, custom_role_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
       RETURNING id`,
      [
        full_name.trim(),
        primary.role,
        email.trim(),
        phone,
        base_salary != null && base_salary !== '' ? parseFloat(base_salary) : 0,
        joined_date || null,
        status || 'Active',
        address?.trim() || null,
        userId,
        primary.custom_role_id,
      ]
    );
    const staffId = inserted.rows[0].id;
    await replaceStaffRoles(client, staffId, roles);

    const result = await client.query(
      `SELECT ${SELECTABLE}, ${ROLES_SUBQUERY} FROM internal_staff s WHERE s.id = $1`,
      [staffId]
    );

    await client.query('COMMIT');

    logActivity({
      actorUserId: req.user?.user_id,
      actorRole: req.user?.role,
      actionType: 'INTERNAL_STAFF_CREATED',
      entityType: 'STAFF',
      entityId: String(staffId),
      details: { full_name: full_name.trim(), roles: roles.map((r) => r.role) },
    }).catch(err => console.error('Activity log failed:', err));

    res.status(201).json({ staff: result.rows[0] });
  } catch (err) {
    await client.query('ROLLBACK');
    if (err.code === '23505') {
      return res.status(409).json({ message: 'A staff member or user with this email/phone already exists' });
    }
    console.error('internalStaff.create error:', err);
    res.status(500).json({ message: 'Internal server error' });
  } finally {
    client.release();
  }
};

exports.update = async (req, res) => {
  const { id } = req.params;
  const allowed = ['full_name', 'email', 'phone', 'base_salary', 'joined_date', 'status', 'address', 'epf_applicable', 'etf_applicable'];
  const body = req.body;
  const rolesProvided = Object.prototype.hasOwnProperty.call(body, 'roles');
  const roles = rolesProvided ? normalizeRoles(body.roles) : null;

  if (body.phone && String(body.phone).trim() && !isValidPhone(body.phone)) {
    return res.status(400).json({ message: 'Enter a valid phone number.' });
  }
  if (rolesProvided) {
    const rolesError = validateRoles(roles);
    if (rolesError) return res.status(400).json({ message: rolesError });
  }

  const setClauses = [];
  const values = [];
  let idx = 1;

  for (const key of allowed) {
    if (Object.prototype.hasOwnProperty.call(body, key)) {
      setClauses.push(`${key} = $${idx++}`);
      const val = body[key];
      values.push(
        val === '' ? null
          : key === 'base_salary' && val != null ? parseFloat(val)
          : key === 'phone' && val ? toE164(val)
          : val
      );
    }
  }

  if (rolesProvided) {
    const primary = roles[0];
    setClauses.push(`role = $${idx++}`);
    values.push(primary.role);
    setClauses.push(`custom_role_id = $${idx++}`);
    values.push(primary.custom_role_id);
  }

  const newPassword = String(body.password || '').trim();
  if (setClauses.length === 0) {
    return res.status(400).json({ message: 'No fields to update' });
  }

  setClauses.push(`updated_at = NOW()`);
  values.push(id);

  const client = await db.pool.connect();
  try {
    await client.query('BEGIN');

    const result = await client.query(
      `UPDATE internal_staff SET ${setClauses.join(', ')} WHERE id = $${idx} RETURNING user_id`,
      values
    );
    if (!result.rows.length) {
      await client.query('ROLLBACK');
      return res.status(404).json({ message: 'Staff member not found' });
    }
    let { user_id: userId } = result.rows[0];

    // "Create a login account" for existing staff who never had one.
    if (newPassword && !userId) {
      const cur = await client.query(
        `SELECT phone, email, ARRAY(SELECT DISTINCT role::text FROM internal_staff_roles WHERE staff_id = $1) AS roles
         FROM internal_staff WHERE id = $1`,
        [id]
      );
      const { phone, email } = cur.rows[0];
      const userRoles = rolesProvided ? [...new Set(roles.map((r) => r.role))] : cur.rows[0].roles;
      if (!phone) {
        await client.query('ROLLBACK');
        return res.status(400).json({ message: 'A phone number is required to create a login' });
      }
      const hash = await bcrypt.hash(newPassword, 10);
      const u = await client.query(
        `INSERT INTO users (mobile_number, password_hash, email, role, is_active)
         VALUES ($1, $2, $3, $4::user_role_enum[], true) RETURNING user_id`,
        [phone, hash, email, userRoles]
      );
      userId = u.rows[0].user_id;
      await client.query('UPDATE internal_staff SET user_id = $1 WHERE id = $2', [userId, id]);
    }

    // Deactivating removes access; reactivating restores it.
    if (body.status && userId) {
      await client.query('UPDATE users SET is_active = $1 WHERE user_id = $2', [body.status !== 'Inactive', userId]);
    }

    if (rolesProvided) {
      await replaceStaffRoles(client, id, roles);
      if (userId) {
        const userRoleArray = [...new Set(roles.map((r) => r.role))];
        await client.query(
          `UPDATE users SET role = $1::user_role_enum[] WHERE user_id = $2`,
          [userRoleArray, userId]
        );
      }
    }

    const staffRow = await client.query(
      `SELECT ${SELECTABLE}, ${ROLES_SUBQUERY} FROM internal_staff s WHERE s.id = $1`,
      [id]
    );

    await client.query('COMMIT');

    if ((rolesProvided || body.status) && userId) {
      invalidatePermissionCache(userId);
    }

    logActivity({
      actorUserId: req.user?.user_id,
      actorRole: req.user?.role,
      actionType: 'INTERNAL_STAFF_UPDATED',
      entityType: 'STAFF',
      entityId: String(id),
      details: {
        updated_fields: allowed.filter(k => Object.prototype.hasOwnProperty.call(body, k)),
        ...(rolesProvided ? { roles: roles.map((r) => r.role) } : {}),
      },
    }).catch(err => console.error('Activity log failed:', err));

    res.json({ staff: staffRow.rows[0] });
  } catch (err) {
    await client.query('ROLLBACK');
    if (err.code === '23505') {
      return res.status(409).json({ message: 'A staff member with this email already exists' });
    }
    console.error('internalStaff.update error:', err);
    res.status(500).json({ message: 'Internal server error' });
  } finally {
    client.release();
  }
};

exports.resetPassword = async (req, res) => {
  const password = String(req.body.password || '').trim();
  if (password.length < 6) return res.status(400).json({ message: 'Password must be at least 6 characters' });
  try {
    const r = await db.query(
      `SELECT s.user_id, s.full_name, u.role::text[] AS roles FROM internal_staff s
       JOIN users u ON u.user_id = s.user_id WHERE s.id = $1`,
      [req.params.id]
    );
    if (!r.rows.length) return res.status(404).json({ message: 'This staff member has no login account' });
    const target = r.rows[0];
    if (target.roles.includes('SUPER_ADMIN') && ![].concat(req.user?.role).includes('SUPER_ADMIN')) {
      return res.status(403).json({ message: 'Only a Super Admin can reset a Super Admin password' });
    }
    await db.query('UPDATE users SET password_hash = $1 WHERE user_id = $2', [await bcrypt.hash(password, 10), target.user_id]);
    logActivity({
      actorUserId: req.user?.user_id, actorRole: req.user?.role,
      actionType: 'INTERNAL_STAFF_PASSWORD_RESET', entityType: 'STAFF', entityId: String(req.params.id),
      details: { full_name: target.full_name },
    }).catch((e) => console.error('Activity log failed:', e));
    res.json({ message: 'Password reset' });
  } catch (err) {
    console.error('internalStaff.resetPassword error:', err);
    res.status(500).json({ message: 'Internal server error' });
  }
};

exports.remove = async (req, res) => {
  const { id } = req.params;
  const client = await db.pool.connect();
  try {
    await client.query('BEGIN');
    const staffResult = await client.query(
      'SELECT full_name, user_id FROM internal_staff WHERE id = $1',
      [id]
    );
    if (!staffResult.rows.length) {
      await client.query('ROLLBACK');
      return res.status(404).json({ message: 'Staff member not found' });
    }
    const { full_name, user_id } = staffResult.rows[0];

    await client.query('DELETE FROM internal_staff WHERE id = $1', [id]);

    if (user_id) {
      // Deactivate rather than delete: the user may still be referenced by
      // activity_log (as actor) or other audit records.
      await client.query('UPDATE users SET is_active = false WHERE user_id = $1', [user_id]);
    }

    await client.query('COMMIT');

    logActivity({
      actorUserId: req.user?.user_id,
      actorRole: req.user?.role,
      actionType: 'INTERNAL_STAFF_REMOVED',
      entityType: 'STAFF',
      entityId: String(id),
      details: { full_name },
    }).catch(err => console.error('Activity log failed:', err));

    res.json({ message: `${full_name} has been removed` });
  } catch (err) {
    await client.query('ROLLBACK');
    if (err.code === '23503') {
      return res.status(409).json({ message: 'This person has salary, sales or recruitment history and cannot be deleted. Deactivate them instead.' });
    }
    console.error('internalStaff.remove error:', err);
    res.status(500).json({ message: 'Internal server error' });
  } finally {
    client.release();
  }
};
