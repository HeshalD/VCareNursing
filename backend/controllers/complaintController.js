// controllers/complaintController.js
// Client complaints — see PLAN_complaints.md.
//
// Client endpoints are scoped to the caller's own client profile (resolved from the token,
// never from the URL). Internal notes, internal attachments and admin names never leave
// the admin endpoints; the client sees replies signed "VCare Support".

const db = require('../config/db');
const { userHasPermission } = require('../middleware/authMiddleware');
const { resolveActorName } = require('../utils/activityLogger');
const { CATEGORIES, PRIORITIES, OPEN_STATUSES, OUTCOMES, ACTION_TYPES } = require('../constants/complaintCategories');
const svc = require('../services/complaintService');
const notify = require('../services/complaintNotify');

const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isUuid = (v) => typeof v === 'string' && uuidRe.test(v);
const clean = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const CLIENT_NAME = 'VCare Support';

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

const fail = (res, label, err) => {
  if (err instanceof HttpError) return res.status(err.status).json({ status: 'error', message: err.message });
  console.error(`${label}:`, err);
  return res.status(500).json({ status: 'error', message: `Failed to ${label}.` });
};

async function resolveClientId(req) {
  const r = await db.query('SELECT client_profile_id FROM client_profiles WHERE user_id = $1', [req.user.user_id]);
  if (!r.rows.length) throw new HttpError(404, 'Client profile not found.');
  return r.rows[0].client_profile_id;
}

const filesFrom = (req) => (Array.isArray(req.files) ? req.files : []).map((f) => ({
  url: f.location, name: f.originalname, mime: f.mimetype,
}));

async function saveAttachments(q, complaintId, messageId, files, { isInternal, userId }) {
  for (const f of files) {
    if (!f.url) continue;
    await q.query(
      `INSERT INTO complaint_attachments (complaint_id, message_id, file_url, file_name, mime_type, is_internal, uploaded_by_user_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [complaintId, messageId, f.url, f.name, f.mime, isInternal, userId]
    );
  }
}

// Validate the optional links in a create/edit body against the complaint's client.
// Returns only the columns that were supplied (null clears a link).
async function validateLinks(q, clientId, body, { allowInternalStaff = false } = {}) {
  const out = {};
  const pick = (k) => (body[k] === '' || body[k] === null ? null : body[k]);

  if ('booking_id' in body) {
    const v = pick('booking_id');
    if (v) {
      if (!isUuid(v)) throw new HttpError(400, 'Invalid booking.');
      const r = await q.query(`SELECT 1 FROM bookings WHERE booking_id = $1 AND client_id = $2`, [v, clientId]);
      if (!r.rows.length) throw new HttpError(400, 'That booking does not belong to this client.');
    }
    out.booking_id = v || null;
  }
  if ('staff_profile_id' in body) {
    const v = pick('staff_profile_id');
    if (v) {
      if (!isUuid(v)) throw new HttpError(400, 'Invalid staff member.');
      const r = await q.query(
        `SELECT 1 FROM booking_staff_assignments bsa JOIN bookings b ON b.booking_id = bsa.booking_id
         WHERE bsa.staff_profile_id = $1 AND b.client_id = $2 LIMIT 1`,
        [v, clientId]
      );
      if (!r.rows.length) throw new HttpError(400, 'That staff member has not served this client.');
    }
    out.staff_profile_id = v || null;
  }
  if ('invoice_kind' in body || 'invoice_ref_id' in body) {
    const kind = pick('invoice_kind');
    const id = pick('invoice_ref_id');
    if (kind || id) {
      if (!['DAILY', 'INVOICE', 'REG_FEE'].includes(kind) || !isUuid(id)) throw new HttpError(400, 'Invalid invoice.');
      const sql = {
        DAILY: `SELECT 1 FROM booking_daily_invoices d JOIN bookings b ON b.booking_id = d.booking_id WHERE d.daily_invoice_id = $1 AND b.client_id = $2`,
        INVOICE: `SELECT 1 FROM invoices WHERE invoice_id = $1 AND client_id = $2`,
        REG_FEE: `SELECT 1 FROM client_reg_fee_invoices WHERE invoice_id = $1 AND client_id = $2`,
      }[kind];
      const r = await q.query(sql, [id, clientId]);
      if (!r.rows.length) throw new HttpError(400, 'That invoice does not belong to this client.');
    }
    out.invoice_kind = kind || null;
    out.invoice_ref_id = id || null;
  }
  if ('quote_id' in body) {
    const v = pick('quote_id');
    if (v) {
      if (!isUuid(v)) throw new HttpError(400, 'Invalid quotation.');
      const r = await q.query(
        `SELECT 1 FROM quotations qt LEFT JOIN service_requests sr ON sr.request_id = qt.request_id
         WHERE qt.quote_id = $1 AND COALESCE(qt.client_id, sr.client_id) = $2`,
        [v, clientId]
      );
      if (!r.rows.length) throw new HttpError(400, 'That quotation does not belong to this client.');
    }
    out.quote_id = v || null;
  }
  if ('rental_agreement_id' in body) {
    const v = pick('rental_agreement_id');
    if (v) {
      if (!isUuid(v)) throw new HttpError(400, 'Invalid rental.');
      const r = await q.query(`SELECT 1 FROM rental_agreements WHERE rental_agreement_id = $1 AND client_id = $2`, [v, clientId]);
      if (!r.rows.length) throw new HttpError(400, 'That rental does not belong to this client.');
    }
    out.rental_agreement_id = v || null;
  }
  if ('product_id' in body) {
    const v = pick('product_id');
    if (v) {
      if (!isUuid(v)) throw new HttpError(400, 'Invalid product.');
      const r = await q.query(`SELECT 1 FROM products WHERE product_id = $1`, [v]);
      if (!r.rows.length) throw new HttpError(400, 'Product not found.');
    }
    out.product_id = v || null;
  }
  if (allowInternalStaff && 'internal_staff_id' in body) {
    const v = pick('internal_staff_id');
    if (v) {
      if (!isUuid(v)) throw new HttpError(400, 'Invalid office staff member.');
      const r = await q.query(`SELECT 1 FROM internal_staff WHERE id = $1`, [v]);
      if (!r.rows.length) throw new HttpError(400, 'Office staff member not found.');
    }
    out.internal_staff_id = v || null;
  }
  return out;
}

function validateCategory(body) {
  const category = clean(body.category, 30);
  const cat = CATEGORIES[category];
  if (!cat) throw new HttpError(400, 'Please choose what the complaint is about.');
  const subcategory = clean(body.subcategory, 40) || null;
  if (subcategory && !cat.subcategories[subcategory]) throw new HttpError(400, 'Invalid complaint type.');
  if (Object.keys(cat.subcategories).length && !subcategory) throw new HttpError(400, 'Please choose what happened.');
  return { category, subcategory, cat };
}

function checkRequiredLinks(cat, links) {
  const map = { booking: 'booking_id', staff: 'staff_profile_id' };
  for (const [k, rule] of Object.entries(cat.links)) {
    if (rule === 'required' && map[k] && !links[map[k]]) {
      throw new HttpError(400, k === 'booking' ? 'Please choose the booking.' : 'Please choose the staff member.');
    }
  }
}

// Shared insert used by the client portal and "log on behalf".
async function insertComplaint(q, { clientId, body, user, source, allowInternalStaff, priorityOverride }) {
  const { category, subcategory, cat } = validateCategory(body);
  const subject = clean(body.subject, 200);
  const description = clean(body.description, 5000);
  if (!subject) throw new HttpError(400, 'Please add a short title.');
  if (!description) throw new HttpError(400, 'Please describe what happened.');

  const links = await validateLinks(q, clientId, body, { allowInternalStaff });
  checkRequiredLinks(cat, links);

  let priority = cat.priority;
  if (priorityOverride && PRIORITIES.includes(priorityOverride)) priority = priorityOverride;
  if (category === 'SAFETY') priority = 'URGENT'; // never downgraded

  const preferred = ['PHONE', 'WHATSAPP', 'EMAIL'].includes(body.preferred_contact) ? body.preferred_contact : null;
  const receivedVia = source === 'ADMIN_ON_BEHALF' && ['PHONE', 'WHATSAPP', 'WALK_IN', 'EMAIL'].includes(body.received_via)
    ? body.received_via : null;
  const slaDue = await svc.computeSlaDue(priority, new Date(), q);

  const cols = ['client_profile_id', 'category', 'subcategory', 'subject', 'description', 'priority',
    'source', 'received_via', 'preferred_contact', 'sla_due_at', 'created_by_user_id', ...Object.keys(links)];
  const vals = [clientId, category, subcategory, subject, description, priority,
    source, receivedVia, preferred, slaDue, user.user_id, ...Object.values(links)];
  const ins = await q.query(
    `INSERT INTO complaints (${cols.join(',')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(',')}) RETURNING *`,
    vals
  );
  const complaint = ins.rows[0];

  const createdBy = source === 'ADMIN_ON_BEHALF'
    ? `Logged by ${(await resolveActorName(user.user_id)) || 'Admin'} on the client's behalf${receivedVia ? ` (via ${receivedVia.replace('_', '-').toLowerCase()})` : ''}`
    : 'Complaint submitted';
  await svc.addSystemMessage(q, complaint.complaint_id, createdBy, 'Complaint submitted');
  if (priority === 'URGENT') {
    await svc.addSystemMessage(q, complaint.complaint_id, 'Marked URGENT — super-admins notified');
  }
  return complaint;
}

// ═════════════════════════════════════════════════════════════════════════════
// CLIENT
// ═════════════════════════════════════════════════════════════════════════════

exports.getLinkOptions = async (req, res) => {
  try {
    const clientId = await resolveClientId(req);
    res.json({ status: 'success', data: await loadLinkOptions(clientId) });
  } catch (err) { fail(res, 'load complaint form options', err); }
};

async function loadLinkOptions(clientId) {
  const [bookings, staff, daily, invoices, regFees, quotes, rentals, products] = await Promise.all([
    db.query(
      `SELECT b.booking_id, b.booking_code, b.service_type, b.status, b.start_date,
              (SELECT pp.full_name FROM patient_profiles pp WHERE pp.patient_id = b.patient_id) AS patient_name
       FROM bookings b WHERE b.client_id = $1 ORDER BY b.created_at DESC LIMIT 100`, [clientId]),
    db.query(
      `SELECT bsa.booking_id, sp.staff_profile_id, sp.full_name, sp.staff_code,
              MIN(bsa.service_start_date) AS from_date,
              CASE WHEN BOOL_OR(bsa.service_end_date IS NULL) THEN NULL ELSE MAX(bsa.service_end_date) END AS to_date
       FROM booking_staff_assignments bsa
       JOIN bookings b ON b.booking_id = bsa.booking_id
       JOIN staff_profiles sp ON sp.staff_profile_id = bsa.staff_profile_id
       WHERE b.client_id = $1
       GROUP BY bsa.booking_id, sp.staff_profile_id, sp.full_name, sp.staff_code
       ORDER BY from_date DESC`, [clientId]),
    db.query(
      `SELECT d.daily_invoice_id AS id, 'DAILY' AS kind, b.booking_code, d.service_date, d.amount, d.status
       FROM booking_daily_invoices d JOIN bookings b ON b.booking_id = d.booking_id
       WHERE b.client_id = $1 AND d.status <> 'PENDING'
       ORDER BY d.service_date DESC LIMIT 90`, [clientId]),
    db.query(
      `SELECT invoice_id AS id, 'INVOICE' AS kind, invoice_code, category, amount, status, created_at
       FROM invoices WHERE client_id = $1 ORDER BY created_at DESC LIMIT 50`, [clientId]),
    db.query(
      `SELECT invoice_id AS id, 'REG_FEE' AS kind, invoice_code, amount, status, created_at
       FROM client_reg_fee_invoices WHERE client_id = $1 ORDER BY created_at DESC LIMIT 10`, [clientId]),
    db.query(
      `SELECT qt.quote_id, qt.estimate_number, qt.status, qt.total_amount, qt.created_at
       FROM quotations qt LEFT JOIN service_requests sr ON sr.request_id = qt.request_id
       WHERE COALESCE(qt.client_id, sr.client_id) = $1 AND qt.status <> 'DRAFT'
       ORDER BY qt.created_at DESC LIMIT 50`, [clientId]),
    db.query(
      `SELECT ra.rental_agreement_id, ra.status, ra.start_date, p.name AS product_name, ru.unit_code
       FROM rental_agreements ra
       JOIN products p ON p.product_id = ra.product_id
       LEFT JOIN rental_units ru ON ru.unit_id = ra.unit_id
       WHERE ra.client_id = $1 ORDER BY ra.start_date DESC LIMIT 50`, [clientId]),
    db.query(`SELECT product_id, name FROM products ORDER BY name LIMIT 500`),
  ]);
  return {
    bookings: bookings.rows,
    staff: staff.rows,
    invoices: [...invoices.rows, ...regFees.rows, ...daily.rows],
    quotes: quotes.rows,
    rentals: rentals.rows,
    products: products.rows,
  };
}

exports.createClientComplaint = async (req, res) => {
  const client = await db.pool.connect();
  try {
    const clientId = await resolveClientId(req);
    await client.query('BEGIN');
    const complaint = await insertComplaint(client, {
      clientId, body: req.body || {}, user: req.user, source: 'CLIENT_PORTAL', allowInternalStaff: false,
    });
    await saveAttachments(client, complaint.complaint_id, null, filesFrom(req), { isInternal: false, userId: req.user.user_id });
    await client.query('COMMIT');

    svc.safeLog(req.user, 'COMPLAINT_CREATED', complaint, { category: complaint.category, priority: complaint.priority, source: 'CLIENT_PORTAL' });
    notify.notifyCreated(complaint.complaint_id);
    res.status(201).json({
      status: 'success',
      data: { complaint_code: complaint.complaint_code, sla_due_at: complaint.sla_due_at, priority: complaint.priority },
    });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    fail(res, 'submit complaint', err);
  } finally {
    client.release();
  }
};

// Client-facing status: ESCALATED is internal, shown as "in review".
const clientStatus = (s) => (s === 'ESCALATED' ? 'IN_REVIEW' : s);

exports.listMyComplaints = async (req, res) => {
  try {
    const clientId = await resolveClientId(req);
    const filter = String(req.query.status || 'all');
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = 10;
    const where = ['c.client_profile_id = $1'];
    if (filter === 'open') where.push(`c.status IN ('OPEN','IN_REVIEW','ESCALATED','RESOLVED')`);
    if (filter === 'resolved') where.push(`c.status IN ('REJECTED','CLOSED')`);

    const [rows, counts] = await Promise.all([
      db.query(
        `SELECT c.complaint_code, c.category, c.subcategory, c.subject, c.status, c.priority, c.created_at,
                c.resolved_at, c.closed_at, c.sla_due_at, b.booking_code,
                (SELECT MAX(m.created_at) FROM complaint_messages m
                 WHERE m.complaint_id = c.complaint_id AND m.kind = 'ADMIN_REPLY') AS last_reply_at
         FROM complaints c LEFT JOIN bookings b ON b.booking_id = c.booking_id
         WHERE ${where.join(' AND ')}
         ORDER BY c.created_at DESC LIMIT ${limit} OFFSET ${(page - 1) * limit}`,
        [clientId]
      ),
      db.query(
        `SELECT COUNT(*) FILTER (WHERE status IN ('OPEN','IN_REVIEW','ESCALATED','RESOLVED'))::int AS open,
                COUNT(*) FILTER (WHERE status IN ('REJECTED','CLOSED'))::int AS resolved,
                COUNT(*)::int AS all_count
         FROM complaints WHERE client_profile_id = $1`, [clientId]
      ),
    ]);
    const cnt = counts.rows[0];
    const total = filter === 'open' ? cnt.open : filter === 'resolved' ? cnt.resolved : cnt.all_count;
    res.json({
      status: 'success',
      data: rows.rows.map((r) => ({ ...r, status: clientStatus(r.status), priority: undefined })),
      counts: { open: cnt.open, resolved: cnt.resolved, all: cnt.all_count },
      pagination: { page, limit, total, pages: Math.max(1, Math.ceil(total / limit)) },
    });
  } catch (err) { fail(res, 'load complaints', err); }
};

async function loadOwnComplaint(req, code) {
  const clientId = await resolveClientId(req);
  const r = await db.query(`SELECT * FROM complaints WHERE complaint_code = $1 AND client_profile_id = $2`, [code, clientId]);
  if (!r.rows.length) throw new HttpError(404, 'Complaint not found.');
  return r.rows[0];
}

exports.getMyComplaint = async (req, res) => {
  try {
    const c = await loadOwnComplaint(req, req.params.code);
    const settings = await svc.getComplaintSettings();
    const [msgs, files, linked] = await Promise.all([
      db.query(
        `SELECT message_id, kind, CASE WHEN kind = 'SYSTEM' THEN client_body ELSE body END AS body, created_at
         FROM complaint_messages
         WHERE complaint_id = $1 AND kind <> 'INTERNAL_NOTE' AND (kind <> 'SYSTEM' OR client_body IS NOT NULL)
         ORDER BY created_at`, [c.complaint_id]),
      db.query(
        `SELECT attachment_id, message_id, file_url, file_name, mime_type, created_at
         FROM complaint_attachments WHERE complaint_id = $1 AND is_internal = FALSE ORDER BY created_at`, [c.complaint_id]),
      describeLinks(c, { forClient: true }),
    ]);
    const reopenUntil = c.resolved_at && ['RESOLVED', 'REJECTED'].includes(c.status)
      ? new Date(new Date(c.resolved_at).getTime() + settings.complaint_reopen_window_days * 86400000) : null;

    res.json({
      status: 'success',
      data: {
        complaint_code: c.complaint_code,
        category: c.category,
        subcategory: c.subcategory,
        subject: c.subject,
        description: c.description,
        status: clientStatus(c.status),
        preferred_contact: c.preferred_contact,
        created_at: c.created_at,
        sla_due_at: c.sla_due_at,
        first_response_at: c.first_response_at,
        resolved_at: c.resolved_at,
        closed_at: c.closed_at,
        resolution_outcome: c.resolution_outcome,
        resolution_summary: c.resolution_summary,
        rejection_reason: c.rejection_reason,
        client_satisfied: c.client_satisfied,
        reopen_until: reopenUntil,
        can_reopen: !!reopenUntil && reopenUntil > new Date(),
        links: linked,
        messages: msgs.rows.map((m) => ({
          ...m,
          author: m.kind === 'CLIENT_REPLY' ? 'You' : m.kind === 'ADMIN_REPLY' ? CLIENT_NAME : null,
          attachments: files.rows.filter((f) => f.message_id === m.message_id),
        })),
        attachments: files.rows.filter((f) => !f.message_id),
      },
    });
  } catch (err) { fail(res, 'load complaint', err); }
};

exports.clientReply = async (req, res) => {
  const client = await db.pool.connect();
  try {
    const c = await loadOwnComplaint(req, req.params.code);
    if (c.status === 'CLOSED') throw new HttpError(400, 'This complaint is closed. Please raise a new one.');
    if (['RESOLVED', 'REJECTED'].includes(c.status)) throw new HttpError(400, 'Use "Reopen" if this is not resolved.');
    const body = clean(req.body?.body, 5000);
    const files = filesFrom(req);
    if (!body && !files.length) throw new HttpError(400, 'Write a message or attach a file.');

    await client.query('BEGIN');
    const m = await client.query(
      `INSERT INTO complaint_messages (complaint_id, kind, body, author_user_id, author_name)
       VALUES ($1, 'CLIENT_REPLY', $2, $3, 'Client') RETURNING message_id`,
      [c.complaint_id, body || '(attachment)', req.user.user_id]
    );
    await saveAttachments(client, c.complaint_id, m.rows[0].message_id, files, { isInternal: false, userId: req.user.user_id });
    await client.query(`UPDATE complaints SET updated_at = NOW() WHERE complaint_id = $1`, [c.complaint_id]);
    await client.query('COMMIT');
    notify.notifyAssignee(c.complaint_id, 'Client replied');
    res.status(201).json({ status: 'success' });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    fail(res, 'send reply', err);
  } finally { client.release(); }
};

exports.clientConfirm = async (req, res) => {
  const client = await db.pool.connect();
  try {
    const c = await loadOwnComplaint(req, req.params.code);
    if (c.status !== 'RESOLVED') throw new HttpError(400, 'Only a resolved complaint can be confirmed.');
    await client.query('BEGIN');
    await client.query(
      `UPDATE complaints SET status = 'CLOSED', client_satisfied = TRUE, closed_at = NOW(), updated_at = NOW()
       WHERE complaint_id = $1`, [c.complaint_id]);
    await svc.addSystemMessage(client, c.complaint_id, 'Client confirmed the complaint is resolved — closed', 'You confirmed this is resolved. Complaint closed.');
    await client.query('COMMIT');
    svc.safeLog(req.user, 'COMPLAINT_CLOSED', c, { by: 'CLIENT', satisfied: true });
    res.json({ status: 'success' });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    fail(res, 'confirm complaint', err);
  } finally { client.release(); }
};

exports.clientReopen = async (req, res) => {
  const client = await db.pool.connect();
  try {
    const c = await loadOwnComplaint(req, req.params.code);
    if (!['RESOLVED', 'REJECTED'].includes(c.status)) throw new HttpError(400, 'This complaint cannot be reopened.');
    const settings = await svc.getComplaintSettings();
    const until = new Date(new Date(c.resolved_at || c.updated_at).getTime() + settings.complaint_reopen_window_days * 86400000);
    if (until < new Date()) throw new HttpError(400, 'The reopen window has passed. Please raise a new complaint.');
    const reason = clean(req.body?.reason, 5000);
    if (!reason) throw new HttpError(400, 'Please tell us what still isn\'t right.');

    const slaDue = await svc.computeSlaDue(c.priority);
    await client.query('BEGIN');
    await client.query(
      `UPDATE complaints SET status = 'IN_REVIEW', reopen_count = reopen_count + 1, client_satisfied = FALSE,
              sla_due_at = $2, overdue_notified_at = NULL, resolved_at = NULL, resolution_outcome = NULL,
              updated_at = NOW()
       WHERE complaint_id = $1`, [c.complaint_id, slaDue]);
    await client.query(
      `INSERT INTO complaint_messages (complaint_id, kind, body, author_user_id, author_name)
       VALUES ($1, 'CLIENT_REPLY', $2, $3, 'Client')`, [c.complaint_id, reason, req.user.user_id]);
    await svc.addSystemMessage(client, c.complaint_id, 'Client reopened the complaint', 'You reopened this complaint. We are reviewing it again.');
    await client.query('COMMIT');
    svc.safeLog(req.user, 'COMPLAINT_REOPENED', c, { reason });
    notify.notifyAssignee(c.complaint_id, 'Client reopened the complaint');
    res.json({ status: 'success' });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    fail(res, 'reopen complaint', err);
  } finally { client.release(); }
};

// ═════════════════════════════════════════════════════════════════════════════
// ADMIN
// ═════════════════════════════════════════════════════════════════════════════

// Human-readable labels for the linked records. forClient hides internal-only links/codes.
async function describeLinks(c, { forClient = false } = {}) {
  const out = {};
  if (c.booking_id) {
    const r = await db.query(
      `SELECT b.booking_id, b.booking_code, b.service_type, b.service_model, b.status,
              (SELECT pp.full_name FROM patient_profiles pp WHERE pp.patient_id = b.patient_id) AS patient_name
       FROM bookings b WHERE b.booking_id = $1`, [c.booking_id]);
    out.booking = r.rows[0] || null;
  }
  if (c.staff_profile_id) {
    const r = await db.query(
      `SELECT sp.staff_profile_id, sp.full_name, sp.staff_code, sp.designation, sp.is_active,
              (SELECT ROUND(AVG(rating)::numeric, 1) FROM staff_reviews sr WHERE sr.staff_profile_id = sp.staff_profile_id
                 AND sr.is_visible AND sr.approval_status = 'APPROVED' AND sr.deleted_at IS NULL) AS avg_rating,
              (SELECT COUNT(*)::int FROM staff_reviews sr WHERE sr.staff_profile_id = sp.staff_profile_id
                 AND sr.is_visible AND sr.approval_status = 'APPROVED' AND sr.deleted_at IS NULL) AS review_count
       FROM staff_profiles sp WHERE sp.staff_profile_id = $1`, [c.staff_profile_id]);
    const s = r.rows[0] || null;
    if (s && forClient) out.staff = { full_name: s.full_name };
    else if (s) out.staff = { ...s, stats: await svc.getStaffComplaintStats({ staffProfileId: s.staff_profile_id }) };
  }
  if (c.internal_staff_id && !forClient) {
    const r = await db.query(`SELECT id, full_name, role, status FROM internal_staff WHERE id = $1`, [c.internal_staff_id]);
    const s = r.rows[0] || null;
    out.internal_staff = s ? { ...s, stats: await svc.getStaffComplaintStats({ internalStaffId: s.id }) } : null;
  }
  if (c.invoice_kind && c.invoice_ref_id) {
    const sql = {
      DAILY: `SELECT d.daily_invoice_id AS id, b.booking_code || ' · ' || TO_CHAR(d.service_date, 'DD Mon YYYY') AS label, d.amount, d.status, b.booking_id
              FROM booking_daily_invoices d JOIN bookings b ON b.booking_id = d.booking_id WHERE d.daily_invoice_id = $1`,
      INVOICE: `SELECT invoice_id AS id, invoice_code AS label, amount, status FROM invoices WHERE invoice_id = $1`,
      REG_FEE: `SELECT invoice_id AS id, invoice_code AS label, amount, status FROM client_reg_fee_invoices WHERE invoice_id = $1`,
    }[c.invoice_kind];
    const r = await db.query(sql, [c.invoice_ref_id]);
    out.invoice = r.rows[0] ? { kind: c.invoice_kind, ...r.rows[0] } : null;
  }
  if (c.quote_id) {
    const r = await db.query(`SELECT quote_id, estimate_number, status, total_amount FROM quotations WHERE quote_id = $1`, [c.quote_id]);
    out.quote = r.rows[0] || null;
  }
  if (c.product_id) {
    const r = await db.query(`SELECT product_id, name FROM products WHERE product_id = $1`, [c.product_id]);
    out.product = r.rows[0] || null;
  }
  if (c.rental_agreement_id) {
    const r = await db.query(
      `SELECT ra.rental_agreement_id, ra.status, p.name AS product_name, ru.unit_code
       FROM rental_agreements ra JOIN products p ON p.product_id = ra.product_id
       LEFT JOIN rental_units ru ON ru.unit_id = ra.unit_id WHERE ra.rental_agreement_id = $1`, [c.rental_agreement_id]);
    out.rental = r.rows[0] || null;
  }
  return out;
}

exports.adminSummary = async (req, res) => {
  try {
    const r = await db.query(
      `SELECT COUNT(*) FILTER (WHERE status = ANY($1))::int AS open,
              COUNT(*) FILTER (WHERE status = ANY($1) AND priority = 'URGENT')::int AS urgent,
              COUNT(*) FILTER (WHERE status = ANY($1) AND sla_due_at < NOW())::int AS overdue,
              COUNT(*) FILTER (WHERE status = ANY($1) AND assigned_to_user_id IS NULL)::int AS unassigned,
              COUNT(*) FILTER (WHERE status = ANY($1) AND assigned_to_user_id = $2)::int AS mine,
              COUNT(*) FILTER (WHERE status = 'ESCALATED' AND escalated_to_user_id = $2)::int AS escalated_to_me,
              COUNT(*) FILTER (WHERE resolved_at >= date_trunc('month', NOW()))::int AS resolved_this_month,
              ROUND((AVG(EXTRACT(EPOCH FROM (resolved_at - created_at)) / 86400)
                FILTER (WHERE resolved_at >= NOW() - INTERVAL '30 days'))::numeric, 1) AS avg_resolution_days
       FROM complaints`,
      [OPEN_STATUSES, req.user.user_id]
    );
    const top = await db.query(
      `SELECT c.complaint_id, c.complaint_code, c.subject, c.category, c.priority, c.status, c.sla_due_at,
              cp.full_name AS client_name
       FROM complaints c JOIN client_profiles cp ON cp.client_profile_id = c.client_profile_id
       WHERE c.status = ANY($1)
       ORDER BY (c.priority = 'URGENT') DESC, (c.sla_due_at < NOW()) DESC, c.sla_due_at ASC
       LIMIT 5`, [OPEN_STATUSES]);
    res.json({ status: 'success', data: { ...r.rows[0], top: top.rows } });
  } catch (err) { fail(res, 'load complaint summary', err); }
};

const SORTS = {
  priority: `(c.priority = 'URGENT') DESC, (c.status = ANY('{OPEN,IN_REVIEW,ESCALATED}') AND c.sla_due_at < NOW()) DESC, (c.status = ANY('{OPEN,IN_REVIEW,ESCALATED}')) DESC, c.sla_due_at ASC`,
  newest: 'c.created_at DESC',
  oldest: 'c.created_at ASC',
  due: 'c.sla_due_at ASC',
};

exports.adminList = async (req, res) => {
  try {
    const qp = req.query;
    const where = [];
    const params = [];
    const add = (sql, v) => { params.push(v); where.push(sql.replace('?', `$${params.length}`)); };

    const status = String(qp.status || 'open');
    if (status === 'open') add('c.status = ANY(?)', OPEN_STATUSES);
    else if (status !== 'all') add('c.status = ?', status.toUpperCase());
    if (qp.category) add('c.category = ?', String(qp.category));
    if (qp.priority) add('c.priority = ?', String(qp.priority));
    if (qp.assignee === 'me') add('c.assigned_to_user_id = ?', req.user.user_id);
    else if (qp.assignee === 'none') where.push('c.assigned_to_user_id IS NULL');
    else if (isUuid(qp.assignee)) add('c.assigned_to_user_id = ?', qp.assignee);
    if (qp.overdue === 'true') where.push(`c.status = ANY('{OPEN,IN_REVIEW,ESCALATED}') AND c.sla_due_at < NOW()`);
    if (isUuid(qp.staff_id)) add('c.staff_profile_id = ?', qp.staff_id);
    if (isUuid(qp.internal_staff_id)) add('c.internal_staff_id = ?', qp.internal_staff_id);
    if (isUuid(qp.client_id)) add('c.client_profile_id = ?', qp.client_id);
    if (isUuid(qp.booking_id)) add('c.booking_id = ?', qp.booking_id);
    if (qp.q) {
      const term = `%${String(qp.q).trim().toLowerCase()}%`;
      params.push(term);
      const p = `$${params.length}`;
      where.push(`(LOWER(c.complaint_code) LIKE ${p} OR LOWER(c.subject) LIKE ${p} OR LOWER(cp.full_name) LIKE ${p}
            OR LOWER(COALESCE(sp.full_name,'')) LIKE ${p} OR LOWER(COALESCE(b.booking_code,'')) LIKE ${p}
            OR LOWER(COALESCE(cp.client_code,'')) LIKE ${p})`);
    }
    const page = Math.max(1, parseInt(qp.page, 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(qp.limit, 10) || 25));
    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const from = `FROM complaints c
                  JOIN client_profiles cp ON cp.client_profile_id = c.client_profile_id
                  LEFT JOIN staff_profiles sp ON sp.staff_profile_id = c.staff_profile_id
                  LEFT JOIN internal_staff ist ON ist.id = c.internal_staff_id
                  LEFT JOIN bookings b ON b.booking_id = c.booking_id`;

    const [rows, total] = await Promise.all([
      db.query(
        `SELECT c.complaint_id, c.complaint_code, c.category, c.subcategory, c.subject, c.priority, c.status,
                c.source, c.created_at, c.sla_due_at, c.resolved_at, c.reopen_count, c.resolution_outcome,
                c.status = ANY('{OPEN,IN_REVIEW,ESCALATED}') AND c.sla_due_at < NOW() AS is_overdue,
                cp.client_profile_id, cp.full_name AS client_name, cp.client_code,
                sp.staff_profile_id, sp.full_name AS staff_name, sp.staff_code,
                ist.full_name AS internal_staff_name,
                b.booking_id, b.booking_code,
                c.assigned_to_user_id,
                (SELECT COALESCE(i.full_name, 'Admin') FROM users u LEFT JOIN internal_staff i ON i.user_id = u.user_id
                 WHERE u.user_id = c.assigned_to_user_id) AS assignee_name
         ${from} ${whereSql}
         ORDER BY ${SORTS[qp.sort] || SORTS.priority}
         LIMIT ${limit} OFFSET ${(page - 1) * limit}`, params),
      db.query(`SELECT COUNT(*)::int AS n ${from} ${whereSql}`, params),
    ]);
    res.json({
      status: 'success',
      data: rows.rows,
      pagination: { page, limit, total: total.rows[0].n, pages: Math.max(1, Math.ceil(total.rows[0].n / limit)) },
    });
  } catch (err) { fail(res, 'load complaints', err); }
};

async function loadComplaint(id) {
  if (!isUuid(id)) throw new HttpError(404, 'Complaint not found.');
  const r = await db.query(`SELECT * FROM complaints WHERE complaint_id = $1`, [id]);
  if (!r.rows.length) throw new HttpError(404, 'Complaint not found.');
  return r.rows[0];
}

exports.adminGet = async (req, res) => {
  try {
    const c = await loadComplaint(req.params.id);
    const [client, msgs, files, actions, links, admins, prior, settings] = await Promise.all([
      db.query(
        `SELECT cp.client_profile_id, cp.full_name, cp.client_code, u.mobile_number, u.email
         FROM client_profiles cp JOIN users u ON u.user_id = cp.user_id WHERE cp.client_profile_id = $1`, [c.client_profile_id]),
      db.query(`SELECT * FROM complaint_messages WHERE complaint_id = $1 ORDER BY created_at`, [c.complaint_id]),
      db.query(`SELECT * FROM complaint_attachments WHERE complaint_id = $1 ORDER BY created_at`, [c.complaint_id]),
      db.query(`SELECT * FROM complaint_actions WHERE complaint_id = $1 ORDER BY created_at`, [c.complaint_id]),
      describeLinks(c),
      svc.listAdminUsers(),
      db.query(
        `SELECT complaint_id, complaint_code, subject, status, created_at FROM complaints
         WHERE client_profile_id = $1 AND complaint_id <> $2 ORDER BY created_at DESC LIMIT 10`,
        [c.client_profile_id, c.complaint_id]),
      svc.getComplaintSettings(),
    ]);
    const nameOf = (uid) => admins.find((a) => a.user_id === uid)?.full_name || null;
    const perms = {};
    for (const k of ['COMPLAINT_ASSIGN', 'COMPLAINT_RESOLVE', 'COMPLAINT_ESCALATE', 'COMPLAINT_GOODWILL_CREDIT',
      'STAFF_ISSUE_WARNING', 'STAFF_DEACTIVATE', 'BOOKING_SWAP_STAFF', 'BOOKING_CORRECT_AMOUNT',
      'BOOKING_UPDATE_RATE', 'BOOKING_PAUSE', 'BOOKING_RESUME', 'BOOKING_TERMINATE', 'INVOICE_CANCEL', 'INVOICE_EDIT_AMOUNT',
      'BOOKING_CHANGE_SCHEDULED_START', 'QUOTATION_EDIT', 'RENTAL_UNIT_RETURN', 'RENTAL_DEPOSIT_REFUND', 'ATTENDANCE_RECORD']) {
      perms[k] = await userHasPermission(req.user, k);
    }
    res.json({
      status: 'success',
      data: {
        ...c,
        is_overdue: OPEN_STATUSES.includes(c.status) && new Date(c.sla_due_at) < new Date(),
        assignee_name: nameOf(c.assigned_to_user_id),
        escalated_to_name: nameOf(c.escalated_to_user_id),
        resolved_by_name: nameOf(c.resolved_by_user_id),
        client: client.rows[0] || null,
        links,
        messages: msgs.rows.map((m) => ({ ...m, attachments: files.rows.filter((f) => f.message_id === m.message_id) })),
        attachments: files.rows.filter((f) => !f.message_id),
        actions: actions.rows,
        prior_complaints: prior.rows,
        admins: admins.map(({ user_id, full_name, is_super_admin }) => ({ user_id, full_name, is_super_admin })),
        permissions: perms,
        reopen_window_days: settings.complaint_reopen_window_days,
      },
    });
  } catch (err) { fail(res, 'load complaint', err); }
};

exports.adminLinkOptions = async (req, res) => {
  try {
    if (!isUuid(req.params.clientId)) throw new HttpError(400, 'Invalid client.');
    const [opts, internal] = await Promise.all([
      loadLinkOptions(req.params.clientId),
      db.query(`SELECT id, full_name, role FROM internal_staff WHERE COALESCE(status,'Active') = 'Active' ORDER BY full_name`),
    ]);
    res.json({ status: 'success', data: { ...opts, internal_staff: internal.rows } });
  } catch (err) { fail(res, 'load complaint form options', err); }
};

exports.adminCreate = async (req, res) => {
  const client = await db.pool.connect();
  try {
    const body = req.body || {};
    if (!isUuid(body.client_profile_id)) throw new HttpError(400, 'Please choose the client.');
    const exists = await db.query(`SELECT 1 FROM client_profiles WHERE client_profile_id = $1`, [body.client_profile_id]);
    if (!exists.rows.length) throw new HttpError(400, 'Client not found.');

    await client.query('BEGIN');
    const complaint = await insertComplaint(client, {
      clientId: body.client_profile_id, body, user: req.user, source: 'ADMIN_ON_BEHALF',
      allowInternalStaff: true, priorityOverride: body.priority,
    });
    await saveAttachments(client, complaint.complaint_id, null, filesFrom(req), { isInternal: false, userId: req.user.user_id });
    await client.query('COMMIT');

    svc.safeLog(req.user, 'COMPLAINT_CREATED', complaint, { category: complaint.category, priority: complaint.priority, source: 'ADMIN_ON_BEHALF' });
    notify.notifyCreated(complaint.complaint_id);
    res.status(201).json({ status: 'success', data: { complaint_id: complaint.complaint_id, complaint_code: complaint.complaint_code } });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    fail(res, 'log complaint', err);
  } finally { client.release(); }
};

exports.adminAssign = async (req, res) => {
  const client = await db.pool.connect();
  try {
    const c = await loadComplaint(req.params.id);
    const target = req.body?.user_id || null;
    const canAssign = await userHasPermission(req.user, 'COMPLAINT_ASSIGN');
    const selfAssign = target === req.user.user_id && await userHasPermission(req.user, 'COMPLAINT_RESOLVE');
    if (!canAssign && !selfAssign) throw new HttpError(403, 'Permission Denied: You do not have access to this action.');

    let name = 'nobody';
    if (target) {
      const admins = await svc.listAdminUsers();
      const a = admins.find((x) => x.user_id === target);
      if (!a) throw new HttpError(400, 'That user cannot own complaints.');
      name = a.full_name;
    }
    await client.query('BEGIN');
    await client.query(
      `UPDATE complaints SET assigned_to_user_id = $2,
              status = CASE WHEN status = 'OPEN' AND $2::uuid IS NOT NULL THEN 'IN_REVIEW' ELSE status END,
              updated_at = NOW()
       WHERE complaint_id = $1`, [c.complaint_id, target]);
    await svc.addSystemMessage(client, c.complaint_id, target ? `Assigned to ${name}` : 'Unassigned',
      c.status === 'OPEN' && target ? 'Your complaint is being reviewed by our team' : null);
    await client.query('COMMIT');
    svc.safeLog(req.user, 'COMPLAINT_ASSIGNED', c, { assigned_to: target, assigned_to_name: name });
    if (target && target !== req.user.user_id) notify.notifyAssignee(c.complaint_id, 'Assigned to you');
    res.json({ status: 'success' });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    fail(res, 'assign complaint', err);
  } finally { client.release(); }
};

// Edit priority / category / links.
exports.adminUpdate = async (req, res) => {
  const client = await db.pool.connect();
  try {
    const c = await loadComplaint(req.params.id);
    const body = req.body || {};
    const sets = [];
    const vals = [c.complaint_id];
    const changes = [];
    const set = (col, v) => { vals.push(v); sets.push(`${col} = $${vals.length}`); };

    let category = c.category;
    if (body.category && body.category !== c.category) {
      const { category: cat, subcategory } = validateCategory(body);
      category = cat;
      set('category', cat); set('subcategory', subcategory);
      changes.push(`Category → ${svc.categoryLabel(cat)}`);
    } else if ('subcategory' in body && body.subcategory !== c.subcategory) {
      validateCategory({ category: c.category, subcategory: body.subcategory });
      set('subcategory', body.subcategory);
    }
    if (body.priority && body.priority !== c.priority) {
      if (!PRIORITIES.includes(body.priority)) throw new HttpError(400, 'Invalid priority.');
      if (category === 'SAFETY' && body.priority !== 'URGENT') throw new HttpError(400, 'Safety complaints are always urgent.');
      set('priority', body.priority);
      if (OPEN_STATUSES.includes(c.status)) {
        set('sla_due_at', await svc.computeSlaDue(body.priority, c.created_at));
        set('overdue_notified_at', null);
      }
      changes.push(`Priority ${c.priority} → ${body.priority}`);
    }
    if (category === 'SAFETY' && c.priority !== 'URGENT' && !body.priority) {
      set('priority', 'URGENT');
      set('sla_due_at', await svc.computeSlaDue('URGENT', c.created_at));
    }
    const links = await validateLinks(db, c.client_profile_id, body, { allowInternalStaff: true });
    for (const [k, v] of Object.entries(links)) {
      if (String(c[k] ?? '') !== String(v ?? '')) { set(k, v); changes.push(`${k.replace(/_id$|_ref_id$/, '').replace(/_/g, ' ')} link updated`); }
    }
    if (!sets.length) return res.json({ status: 'success', data: { changed: false } });

    await client.query('BEGIN');
    await client.query(`UPDATE complaints SET ${sets.join(', ')}, updated_at = NOW() WHERE complaint_id = $1`, vals);
    if (changes.length) await svc.addSystemMessage(client, c.complaint_id, changes.join(' · '));
    await client.query('COMMIT');
    svc.safeLog(req.user, 'COMPLAINT_UPDATED', c, { changes });
    res.json({ status: 'success', data: { changed: true } });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    fail(res, 'update complaint', err);
  } finally { client.release(); }
};

exports.adminMessage = async (req, res) => {
  const client = await db.pool.connect();
  try {
    const c = await loadComplaint(req.params.id);
    const kind = req.body?.kind === 'INTERNAL_NOTE' ? 'INTERNAL_NOTE' : 'ADMIN_REPLY';
    if (kind === 'ADMIN_REPLY' && c.status === 'CLOSED') throw new HttpError(400, 'This complaint is closed.');
    const body = clean(req.body?.body, 5000);
    const files = filesFrom(req);
    if (!body && !files.length) throw new HttpError(400, 'Write a message or attach a file.');
    const actorName = (await resolveActorName(req.user.user_id)) || 'Admin';

    await client.query('BEGIN');
    const m = await client.query(
      `INSERT INTO complaint_messages (complaint_id, kind, body, author_user_id, author_name)
       VALUES ($1,$2,$3,$4,$5) RETURNING message_id`,
      [c.complaint_id, kind, body || '(attachment)', req.user.user_id, actorName]);
    await saveAttachments(client, c.complaint_id, m.rows[0].message_id, files, { isInternal: kind === 'INTERNAL_NOTE', userId: req.user.user_id });
    if (kind === 'ADMIN_REPLY') {
      await client.query(
        `UPDATE complaints SET first_response_at = COALESCE(first_response_at, NOW()),
                status = CASE WHEN status = 'OPEN' THEN 'IN_REVIEW' ELSE status END,
                assigned_to_user_id = COALESCE(assigned_to_user_id, $2),
                updated_at = NOW()
         WHERE complaint_id = $1`, [c.complaint_id, req.user.user_id]);
    } else {
      await client.query(`UPDATE complaints SET updated_at = NOW() WHERE complaint_id = $1`, [c.complaint_id]);
    }
    await client.query('COMMIT');
    svc.safeLog(req.user, kind === 'ADMIN_REPLY' ? 'COMPLAINT_REPLIED' : 'COMPLAINT_NOTE_ADDED', c);
    if (kind === 'ADMIN_REPLY') notify.notifyAdminReply(c.complaint_id);
    res.status(201).json({ status: 'success' });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    fail(res, 'save message', err);
  } finally { client.release(); }
};

exports.adminEscalate = async (req, res) => {
  const client = await db.pool.connect();
  try {
    const c = await loadComplaint(req.params.id);
    if (!OPEN_STATUSES.includes(c.status)) throw new HttpError(400, 'Only an open complaint can be escalated.');
    const reason = clean(req.body?.reason, 2000);
    if (!reason) throw new HttpError(400, 'Please give a reason.');
    const admins = await svc.listAdminUsers();
    const target = admins.find((a) => a.user_id === req.body?.to_user_id && a.is_super_admin);
    if (!target) throw new HttpError(400, 'Choose a super-admin to escalate to.');

    await client.query('BEGIN');
    await client.query(
      `UPDATE complaints SET status = 'ESCALATED', escalated_to_user_id = $2, updated_at = NOW() WHERE complaint_id = $1`,
      [c.complaint_id, target.user_id]);
    await svc.addSystemMessage(client, c.complaint_id, `Escalated to ${target.full_name}: ${reason}`);
    await client.query('COMMIT');
    svc.safeLog(req.user, 'COMPLAINT_ESCALATED', c, { to: target.user_id, to_name: target.full_name, reason });
    notify.notifyEscalated(c.complaint_id, reason);
    res.json({ status: 'success' });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    fail(res, 'escalate complaint', err);
  } finally { client.release(); }
};

exports.adminResolve = async (req, res) => {
  const client = await db.pool.connect();
  try {
    const c = await loadComplaint(req.params.id);
    if (!OPEN_STATUSES.includes(c.status)) throw new HttpError(400, 'This complaint is not open.');
    const outcome = req.body?.outcome;
    if (!OUTCOMES.includes(outcome)) throw new HttpError(400, 'Choose an outcome.');
    const summary = clean(req.body?.summary, 5000);
    if (!summary) throw new HttpError(400, 'Write the message the client will see.');
    const label = { UPHELD: 'upheld', PARTIALLY_UPHELD: 'partially upheld', NOT_UPHELD: 'not upheld' }[outcome];

    await client.query('BEGIN');
    await client.query(
      `UPDATE complaints SET status = 'RESOLVED', resolution_outcome = $2, resolution_summary = $3,
              resolved_at = NOW(), resolved_by_user_id = $4, rejection_reason = NULL,
              first_response_at = COALESCE(first_response_at, NOW()), updated_at = NOW()
       WHERE complaint_id = $1`, [c.complaint_id, outcome, summary, req.user.user_id]);
    await svc.addSystemMessage(client, c.complaint_id, `Resolved — ${label}`, 'Your complaint has been resolved');
    await client.query('COMMIT');
    svc.safeLog(req.user, 'COMPLAINT_RESOLVED', c, { outcome });
    notify.notifyOutcome(c.complaint_id, 'RESOLVED', { email: req.body?.notify_email !== false, whatsapp: req.body?.notify_whatsapp !== false });
    res.json({ status: 'success' });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    fail(res, 'resolve complaint', err);
  } finally { client.release(); }
};

exports.adminReject = async (req, res) => {
  const client = await db.pool.connect();
  try {
    const c = await loadComplaint(req.params.id);
    if (!OPEN_STATUSES.includes(c.status)) throw new HttpError(400, 'This complaint is not open.');
    const reason = clean(req.body?.reason, 5000);
    if (!reason) throw new HttpError(400, 'Write the reason the client will see.');

    await client.query('BEGIN');
    await client.query(
      `UPDATE complaints SET status = 'REJECTED', rejection_reason = $2, resolution_outcome = 'NOT_UPHELD',
              resolved_at = NOW(), resolved_by_user_id = $3,
              first_response_at = COALESCE(first_response_at, NOW()), updated_at = NOW()
       WHERE complaint_id = $1`, [c.complaint_id, reason, req.user.user_id]);
    await svc.addSystemMessage(client, c.complaint_id, 'Rejected — not upheld', 'Your complaint was reviewed and closed');
    await client.query('COMMIT');
    svc.safeLog(req.user, 'COMPLAINT_REJECTED', c, { reason });
    notify.notifyOutcome(c.complaint_id, 'REJECTED', { email: req.body?.notify_email !== false, whatsapp: req.body?.notify_whatsapp !== false });
    res.json({ status: 'success' });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    fail(res, 'reject complaint', err);
  } finally { client.release(); }
};

// Manual link for actions that have no endpoint of their own (forwarded to tech, phone call, ...).
exports.adminAddAction = async (req, res) => {
  try {
    const c = await loadComplaint(req.params.id);
    const type = req.body?.action_type;
    if (!ACTION_TYPES[type]) throw new HttpError(400, 'Invalid action type.');
    const summary = clean(req.body?.summary, 1000) || ACTION_TYPES[type];
    const row = await svc.linkComplaintAction(db, {
      complaintId: c.complaint_id, actionType: type, summary, user: req.user,
      entityType: clean(req.body?.entity_type, 40) || null, entityId: clean(req.body?.entity_id, 64) || null,
    });
    res.status(201).json({ status: 'success', data: row });
  } catch (err) { fail(res, 'record action', err); }
};

// Goodwill credit → client wallet. Uses the WALLET_ADJUSTMENT ledger category, which the
// statement, wallet breakdown and reconciliation already understand (services/walletLedger.js).
exports.adminGoodwillCredit = async (req, res) => {
  const client = await db.pool.connect();
  try {
    const c = await loadComplaint(req.params.id);
    const amount = Math.round(Number(req.body?.amount) * 100) / 100;
    if (!Number.isFinite(amount) || amount <= 0) throw new HttpError(400, 'Enter an amount greater than 0.');
    if (amount > 500000) throw new HttpError(400, 'Amount is too large.');
    const note = clean(req.body?.note, 500);
    if (!note) throw new HttpError(400, 'Add a note explaining the credit.');

    await client.query('BEGIN');
    await client.query(`SELECT wallet_balance FROM client_profiles WHERE client_profile_id = $1 FOR UPDATE`, [c.client_profile_id]);
    const tx = await client.query(
      `INSERT INTO transactions (client_id, booking_id, category, transaction_type, amount, status, notes, verified_by, created_at)
       VALUES ($1, $2, 'WALLET_ADJUSTMENT', 'CREDIT', $3, 'COMPLETED', $4, $5, NOW())
       RETURNING transaction_id`,
      [c.client_profile_id, c.booking_id, amount, `Goodwill credit — complaint ${c.complaint_code}: ${note}`, req.user.user_id]);
    await client.query(
      `UPDATE client_profiles SET wallet_balance = COALESCE(wallet_balance, 0) + $1 WHERE client_profile_id = $2`,
      [amount, c.client_profile_id]);
    await svc.linkComplaintAction(client, {
      complaintId: c.complaint_id, actionType: 'GOODWILL_CREDIT', entityType: 'TRANSACTION',
      entityId: tx.rows[0].transaction_id, amount, summary: `Goodwill credit Rs. ${amount.toLocaleString('en-LK')} to wallet — ${note}`,
      user: req.user,
    });
    await client.query('COMMIT');
    svc.safeLog(req.user, 'COMPLAINT_GOODWILL_CREDIT', c, { amount, note, transaction_id: tx.rows[0].transaction_id });
    res.status(201).json({ status: 'success', data: { transaction_id: tx.rows[0].transaction_id } });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    fail(res, 'give goodwill credit', err);
  } finally { client.release(); }
};

// ── Disciplinary records (care staff + internal staff) ─────────────────────────

async function listDisciplinary(col, id) {
  const r = await db.query(
    `SELECT d.*, c.complaint_code FROM staff_disciplinary_records d
     LEFT JOIN complaints c ON c.complaint_id = d.complaint_id
     WHERE d.${col} = $1 ORDER BY d.created_at DESC`, [id]);
  return r.rows;
}

async function staffComplaintList(col, id) {
  const r = await db.query(
    `SELECT c.complaint_id, c.complaint_code, c.subject, c.category, c.status, c.priority, c.resolution_outcome,
            c.created_at, cp.full_name AS client_name, b.booking_code
     FROM complaints c JOIN client_profiles cp ON cp.client_profile_id = c.client_profile_id
     LEFT JOIN bookings b ON b.booking_id = c.booking_id
     WHERE c.${col} = $1 ORDER BY c.created_at DESC LIMIT 100`, [id]);
  return r.rows;
}

exports.staffComplaints = async (req, res) => {
  try {
    const kind = req.params.kind === 'internal' ? 'internal' : 'care';
    const id = req.params.id;
    if (!isUuid(id)) throw new HttpError(400, 'Invalid staff id.');
    const col = kind === 'internal' ? 'internal_staff_id' : 'staff_profile_id';
    const [complaints, records, stats] = await Promise.all([
      staffComplaintList(col, id),
      listDisciplinary(col, id),
      svc.getStaffComplaintStats(kind === 'internal' ? { internalStaffId: id } : { staffProfileId: id }),
    ]);
    res.json({ status: 'success', data: { complaints, disciplinary: records, stats } });
  } catch (err) { fail(res, 'load staff complaints', err); }
};

exports.issueWarning = async (req, res) => {
  const client = await db.pool.connect();
  try {
    const kind = req.params.kind === 'internal' ? 'internal' : 'care';
    const id = req.params.id;
    if (!isUuid(id)) throw new HttpError(400, 'Invalid staff id.');
    const level = req.body?.level;
    if (!['NOTE', 'VERBAL', 'WRITTEN', 'FINAL'].includes(level)) throw new HttpError(400, 'Choose a level.');
    const reason = clean(req.body?.reason, 2000);
    if (!reason) throw new HttpError(400, 'Give a reason.');
    const complaintId = isUuid(req.body?.complaint_id) ? req.body.complaint_id : null;

    const who = kind === 'internal'
      ? await db.query(`SELECT id, full_name FROM internal_staff WHERE id = $1`, [id])
      : await db.query(`SELECT staff_profile_id AS id, full_name, staff_code FROM staff_profiles WHERE staff_profile_id = $1`, [id]);
    if (!who.rows.length) throw new HttpError(404, 'Staff member not found.');
    const actorName = (await resolveActorName(req.user.user_id)) || 'Admin';

    await client.query('BEGIN');
    const ins = await client.query(
      `INSERT INTO staff_disciplinary_records (staff_profile_id, internal_staff_id, complaint_id, level, reason, issued_by_user_id, issued_by_name)
       VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
      [kind === 'care' ? id : null, kind === 'internal' ? id : null, complaintId, level, reason, req.user.user_id, actorName]);
    if (complaintId) {
      await svc.linkComplaintAction(client, {
        complaintId, actionType: 'STAFF_WARNING', entityType: kind === 'internal' ? 'INTERNAL_STAFF' : 'STAFF',
        entityId: id, summary: `${level.charAt(0) + level.slice(1).toLowerCase()} warning to ${who.rows[0].full_name}: ${reason}`,
        user: req.user,
      });
    }
    await client.query('COMMIT');

    const finals = await db.query(
      `SELECT COUNT(*)::int AS n FROM staff_disciplinary_records WHERE ${kind === 'internal' ? 'internal_staff_id' : 'staff_profile_id'} = $1 AND level = 'FINAL'`, [id]);
    try {
      const { logActivity } = require('../utils/activityLogger');
      await logActivity({
        actorUserId: req.user.user_id, actorRole: svc.actorRoleOf(req.user), actionType: 'STAFF_WARNING_ISSUED',
        entityType: kind === 'internal' ? 'INTERNAL_STAFF' : 'STAFF', entityId: String(id),
        details: { level, reason, complaint_id: complaintId, staff_name: who.rows[0].full_name },
      });
    } catch (e) { console.error('Activity log failed (STAFF_WARNING_ISSUED):', e.message); }
    res.status(201).json({ status: 'success', data: { record: ins.rows[0], final_count: finals.rows[0].n } });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    fail(res, 'issue warning', err);
  } finally { client.release(); }
};

// ── Settings ──────────────────────────────────────────────────────────────────

exports.getSettings = async (req, res) => {
  try { res.json({ status: 'success', data: await svc.getComplaintSettings() }); }
  catch (err) { fail(res, 'load complaint settings', err); }
};

exports.updateSettings = async (req, res) => {
  try {
    const out = {};
    for (const key of Object.keys(svc.SETTING_DEFAULTS)) {
      if (!(key in (req.body || {}))) continue;
      const n = Number(req.body[key]);
      if (!Number.isFinite(n) || n <= 0 || n > 2000) throw new HttpError(400, `Invalid value for ${key}.`);
      out[key] = n;
      await db.query(
        `INSERT INTO system_settings (setting_key, setting_value, updated_by, updated_at) VALUES ($1, $2::jsonb, $3, NOW())
         ON CONFLICT (setting_key) DO UPDATE SET setting_value = EXCLUDED.setting_value, updated_by = EXCLUDED.updated_by, updated_at = NOW()`,
        [key, JSON.stringify(n), req.user.user_id]);
    }
    try {
      const { logActivity } = require('../utils/activityLogger');
      await logActivity({ actorUserId: req.user.user_id, actorRole: svc.actorRoleOf(req.user), actionType: 'COMPLAINT_SETTINGS_UPDATED', entityType: 'SETTINGS', entityId: 'complaints', details: out });
    } catch (e) { console.error('Activity log failed (COMPLAINT_SETTINGS_UPDATED):', e.message); }
    res.json({ status: 'success', data: await svc.getComplaintSettings() });
  } catch (err) { fail(res, 'save complaint settings', err); }
};
