// services/complaintNotify.js
// Outbound messages for the complaints feature. Every function is fire-and-forget:
// it never throws, so a failed email/WhatsApp can't undo a complaint action.
//
// WhatsApp uses Meta templates that must be approved first (see WHATSAPP_TEMPLATES.md).
// Until COMPLAINT_WA_TEMPLATES_APPROVED=true is set, only email goes out.
// Client-facing text is always signed "VCare Support".

const db = require('../config/db');
const sendEmail = require('../utils/email');
const { listAdminUsers, categoryLabel } = require('./complaintService');

const waEnabled = () => process.env.COMPLAINT_WA_TEMPLATES_APPROVED === 'true';
const baseUrl = () => (process.env.CLIENT_URL || '').split(',')[0].trim().replace(/\/+$/, '');

const fmt = (d) => new Date(d).toLocaleString('en-GB', {
  timeZone: 'Asia/Colombo', weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit',
});

async function loadClientContact(complaintId) {
  const r = await db.query(
    `SELECT c.complaint_id, c.complaint_code, c.subject, c.category, c.priority, c.sla_due_at,
            c.resolution_summary, c.rejection_reason, c.assigned_to_user_id, c.escalated_to_user_id,
            cp.full_name AS client_name, u.email AS client_email, u.mobile_number AS client_phone
     FROM complaints c
     JOIN client_profiles cp ON cp.client_profile_id = c.client_profile_id
     JOIN users u ON u.user_id = cp.user_id
     WHERE c.complaint_id = $1`,
    [complaintId]
  );
  return r.rows[0] || null;
}

async function safely(label, fn) {
  try { await fn(); } catch (err) { console.error(`[complaintNotify] ${label} failed:`, err.message); }
}

function clientLink(code) { return `${baseUrl()}/client/complaints/${code}`; }
function adminLink(id) { return `${baseUrl()}/admin/complaints/${id}`; }

async function emailClient(c, subject, lines) {
  if (!c.client_email) return;
  const text = [`Dear ${c.client_name},`, '', ...lines, '', `View your complaint: ${clientLink(c.complaint_code)}`, '', 'VCare Support'].join('\n');
  await sendEmail({ email: c.client_email, subject, message: text });
}

async function emailUsers(users, subject, lines) {
  const seen = new Set();
  for (const u of users) {
    if (!u?.email || seen.has(u.email)) continue;
    seen.add(u.email);
    await safely(`admin email to ${u.email}`, () => sendEmail({ email: u.email, subject, message: lines.join('\n') }));
  }
}

async function adminsByIds(ids) {
  const all = await listAdminUsers();
  const want = new Set(ids.filter(Boolean));
  return all.filter((u) => want.has(u.user_id));
}

// ── Client-facing ─────────────────────────────────────────────────────────────

async function notifyCreated(complaintId) {
  await safely('notifyCreated', async () => {
    const c = await loadClientContact(complaintId);
    if (!c) return;
    const replyBy = fmt(c.sla_due_at);
    await safely('client email', () => emailClient(c, `We received your complaint ${c.complaint_code}`, [
      `Thank you for telling us. Your complaint "${c.subject}" has been received.`,
      `Reference: ${c.complaint_code}`,
      `We will reply by ${replyBy}.`,
    ]));
    if (waEnabled() && c.client_phone) {
      const { sendComplaintReceived } = require('../utils/metaWhatsapp');
      await safely('client WhatsApp', () => sendComplaintReceived(c.client_phone, c.client_name, c.complaint_code, replyBy));
    }

    // Admins: urgent → every super-admin immediately. Others are picked up from the inbox badge.
    if (c.priority === 'URGENT') {
      const admins = (await listAdminUsers()).filter((u) => u.is_super_admin);
      await emailUsers(admins, `URGENT complaint ${c.complaint_code}: ${categoryLabel(c.category)}`, [
        `An urgent complaint was submitted by ${c.client_name}.`,
        `Subject: ${c.subject}`,
        `Category: ${categoryLabel(c.category)}`,
        `Reply due: ${fmt(c.sla_due_at)}`,
        '',
        `Open: ${adminLink(c.complaint_id)}`,
      ]);
    }
  });
}

async function notifyAdminReply(complaintId) {
  await safely('notifyAdminReply', async () => {
    const c = await loadClientContact(complaintId);
    if (!c) return;
    await safely('client email', () => emailClient(c, `New reply on your complaint ${c.complaint_code}`, [
      `VCare Support has replied to your complaint "${c.subject}".`,
    ]));
    if (waEnabled() && c.client_phone) {
      const { sendComplaintReply } = require('../utils/metaWhatsapp');
      await safely('client WhatsApp', () => sendComplaintReply(c.client_phone, c.client_name, c.complaint_code));
    }
  });
}

// outcome: 'RESOLVED' | 'REJECTED'
async function notifyOutcome(complaintId, outcome, { email = true, whatsapp = true } = {}) {
  await safely('notifyOutcome', async () => {
    const c = await loadClientContact(complaintId);
    if (!c) return;
    const resolved = outcome === 'RESOLVED';
    if (email) {
      await safely('client email', () => emailClient(c,
        resolved ? `Your complaint ${c.complaint_code} has been resolved` : `Update on your complaint ${c.complaint_code}`,
        resolved
          ? [c.resolution_summary || '', '', 'Please open the link below and let us know if this is resolved for you.']
          : [c.rejection_reason || '', '', 'If you disagree, you can reopen the complaint from the link below.']
      ));
    }
    if (whatsapp && waEnabled() && c.client_phone) {
      const { sendComplaintOutcome } = require('../utils/metaWhatsapp');
      await safely('client WhatsApp', () => sendComplaintOutcome(c.client_phone, c.client_name, c.complaint_code, resolved ? 'resolved' : 'closed'));
    }
  });
}

// ── Admin-facing ──────────────────────────────────────────────────────────────

async function notifyAssignee(complaintId, reason) {
  await safely('notifyAssignee', async () => {
    const c = await loadClientContact(complaintId);
    if (!c?.assigned_to_user_id) return;
    const users = await adminsByIds([c.assigned_to_user_id]);
    await emailUsers(users, `Complaint ${c.complaint_code}: ${reason}`, [
      `${reason} — ${c.client_name}: "${c.subject}"`,
      '',
      `Open: ${adminLink(c.complaint_id)}`,
    ]);
  });
}

async function notifyEscalated(complaintId, reason) {
  await safely('notifyEscalated', async () => {
    const c = await loadClientContact(complaintId);
    if (!c?.escalated_to_user_id) return;
    const users = await adminsByIds([c.escalated_to_user_id]);
    await emailUsers(users, `Complaint ${c.complaint_code} escalated to you`, [
      `Complaint from ${c.client_name}: "${c.subject}"`,
      `Reason for escalation: ${reason}`,
      '',
      `Open: ${adminLink(c.complaint_id)}`,
    ]);
  });
}

async function notifyOverdue(complaintId) {
  await safely('notifyOverdue', async () => {
    const c = await loadClientContact(complaintId);
    if (!c) return;
    const admins = (await listAdminUsers()).filter((u) => u.is_super_admin || u.user_id === c.assigned_to_user_id);
    await emailUsers(admins, `OVERDUE complaint ${c.complaint_code}`, [
      `The reply to complaint ${c.complaint_code} was due ${fmt(c.sla_due_at)}.`,
      `${c.client_name}: "${c.subject}"`,
      '',
      `Open: ${adminLink(c.complaint_id)}`,
    ]);
  });
}

module.exports = { notifyCreated, notifyAdminReply, notifyOutcome, notifyAssignee, notifyEscalated, notifyOverdue };
