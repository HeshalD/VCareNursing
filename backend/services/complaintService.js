// services/complaintService.js
// Shared complaint logic: SLA deadlines, status changes (each writes a SYSTEM timeline row and
// an activity_log entry), linking corrective actions, and staff complaint stats.
// Plan: PLAN_complaints.md.
//
// Every function that writes takes a pg client (`q`) so callers can run it inside their own
// transaction — e.g. a staff swap that links itself to a complaint commits or rolls back together.

const db = require('../config/db');
const { logActivity, resolveActorName } = require('../utils/activityLogger');
const { CATEGORIES, OPEN_STATUSES, ACTION_TYPES } = require('../constants/complaintCategories');

const SETTING_DEFAULTS = {
  complaint_sla_hours_urgent: 4,
  complaint_sla_hours_high: 24,
  complaint_sla_hours_normal: 72,
  complaint_sla_hours_low: 120,
  complaint_reopen_window_days: 7,
  complaint_auto_close_days: 7,
};

// Roles that count as back-office users (owners / escalation targets). Compared as text so
// a role missing from the enum on some database can't make the query fail.
const ADMIN_ROLES = ['SUPER_ADMIN', 'ACCOUNTS', 'COORDINATOR', 'CUSTOM_ROLE', 'FRONTDESK', 'STORE_MANAGER', 'SALES'];

async function getComplaintSettings(q = db) {
  const res = await q.query(
    `SELECT setting_key, setting_value FROM system_settings WHERE setting_key = ANY($1)`,
    [Object.keys(SETTING_DEFAULTS)]
  );
  const out = { ...SETTING_DEFAULTS };
  for (const r of res.rows) {
    const n = Number(r.setting_value);
    if (Number.isFinite(n) && n > 0) out[r.setting_key] = n;
  }
  return out;
}

async function computeSlaDue(priority, from = new Date(), q = db) {
  const s = await getComplaintSettings(q);
  const hours = s[`complaint_sla_hours_${String(priority || 'NORMAL').toLowerCase()}`] ?? s.complaint_sla_hours_normal;
  return new Date(new Date(from).getTime() + hours * 3600 * 1000);
}

function actorRoleOf(user) {
  const raw = Array.isArray(user?.role) ? user.role[0] : user?.role;
  return typeof raw === 'string' ? raw.replace(/\{|\}/g, '').split(',')[0].trim() : (raw ? String(raw) : null);
}

function isClientUser(user) {
  const raw = user?.role;
  const roles = Array.isArray(raw) ? raw : String(raw || '').replace(/\{|\}/g, '').split(',');
  return roles.map((r) => String(r).trim()).includes('CLIENT');
}

// SYSTEM timeline row. clientBody = what the client sees (null → admins only).
async function addSystemMessage(q, complaintId, body, clientBody = null) {
  await q.query(
    `INSERT INTO complaint_messages (complaint_id, kind, body, client_body, author_name)
     VALUES ($1, 'SYSTEM', $2, $3, 'System')`,
    [complaintId, body, clientBody]
  );
}

async function safeLog(user, actionType, complaint, details = {}) {
  try {
    await logActivity({
      actorUserId: user?.user_id || null,
      actorRole: actorRoleOf(user),
      actionType,
      entityType: 'COMPLAINT',
      entityId: String(complaint.complaint_id),
      details: { complaint_code: complaint.complaint_code, ...details },
    });
  } catch (err) {
    console.error(`Activity log failed (${actionType}):`, err.message);
  }
}

/**
 * Link a corrective action to a complaint. Call inside the action's own transaction
 * (pass its client as `q`) so the link and the action commit together.
 * Silently does nothing when complaintId is empty — callers can pass req.body.complaint_id as-is.
 */
async function linkComplaintAction(q, { complaintId, actionType, entityType = null, entityId = null, summary, amount = null, user }) {
  if (!complaintId) return null;
  const exists = await q.query(`SELECT complaint_id, complaint_code FROM complaints WHERE complaint_id = $1`, [complaintId]);
  if (!exists.rows.length) return null;
  const type = ACTION_TYPES[actionType] ? actionType : 'OTHER';
  const actorName = user?.user_id ? (await resolveActorName(user.user_id)) || 'Admin' : 'Admin';
  const res = await q.query(
    `INSERT INTO complaint_actions
       (complaint_id, action_type, entity_type, entity_id, summary, amount, performed_by_user_id, performed_by_name)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
    [complaintId, type, entityType, entityId != null ? String(entityId) : null,
      summary || ACTION_TYPES[type], amount, user?.user_id || null, actorName]
  );
  await addSystemMessage(q, complaintId, `Action taken: ${summary || ACTION_TYPES[type]}`);
  await q.query(`UPDATE complaints SET updated_at = NOW() WHERE complaint_id = $1`, [complaintId]);
  await safeLog(user, 'COMPLAINT_ACTION_LINKED', exists.rows[0], { action_type: type, entity_type: entityType, entity_id: entityId, summary });
  return res.rows[0];
}

// Fire-and-forget wrapper for endpoints that already committed their action
// (they can't share a transaction); never throws.
async function linkComplaintActionSafe(args) {
  if (!args?.complaintId) return null;
  try {
    return await linkComplaintAction(db, args);
  } catch (err) {
    console.error('linkComplaintAction failed:', err.message);
    return null;
  }
}

// Upheld + partially upheld complaints count against the staff member; others are shown but not counted.
async function getStaffComplaintStats({ staffProfileId = null, internalStaffId = null }, q = db) {
  const col = staffProfileId ? 'staff_profile_id' : 'internal_staff_id';
  const id = staffProfileId || internalStaffId;
  if (!id) return { total: 0, upheld: 0, open: 0, warnings: 0, last_warning_level: null };
  const c = await q.query(
    `SELECT COUNT(*)::int AS total,
            COUNT(*) FILTER (WHERE resolution_outcome IN ('UPHELD','PARTIALLY_UPHELD'))::int AS upheld,
            COUNT(*) FILTER (WHERE status = ANY($2))::int AS open
     FROM complaints WHERE ${col} = $1`,
    [id, OPEN_STATUSES]
  );
  const w = await q.query(
    `SELECT COUNT(*) FILTER (WHERE level <> 'NOTE')::int AS warnings,
            (ARRAY_AGG(level ORDER BY created_at DESC) FILTER (WHERE level <> 'NOTE'))[1] AS last_warning_level
     FROM staff_disciplinary_records WHERE ${col} = $1`,
    [id]
  );
  return { ...c.rows[0], ...w.rows[0] };
}

async function listAdminUsers(q = db) {
  const res = await q.query(
    `SELECT u.user_id,
            COALESCE(ist.full_name, sp.full_name, 'Admin') AS full_name,
            COALESCE(ist.email, u.email) AS email,
            u.mobile_number,
            'SUPER_ADMIN' = ANY(u.role::text[]) AS is_super_admin
     FROM users u
     LEFT JOIN internal_staff ist ON ist.user_id = u.user_id
     LEFT JOIN staff_profiles sp ON sp.user_id = u.user_id
     WHERE u.is_active IS NOT FALSE
       AND u.role::text[] && $1::text[]
     ORDER BY is_super_admin DESC, full_name`,
    [ADMIN_ROLES]
  );
  return res.rows;
}

const categoryLabel = (code) => CATEGORIES[code]?.label || code;
const subcategoryLabel = (cat, sub) => CATEGORIES[cat]?.subcategories?.[sub] || sub || null;

module.exports = {
  getComplaintSettings,
  computeSlaDue,
  actorRoleOf,
  isClientUser,
  addSystemMessage,
  safeLog,
  linkComplaintAction,
  linkComplaintActionSafe,
  getStaffComplaintStats,
  listAdminUsers,
  categoryLabel,
  subcategoryLabel,
  SETTING_DEFAULTS,
};
