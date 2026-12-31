// controllers/billingApprovalController.js
// The "Charges to approve" list (services/billingApprovals.js).
const db = require('../config/db');
const approvals = require('../services/billingApprovals');
const { logActivity } = require('../utils/activityLogger');

const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isSuperAdmin = (user) => [].concat(user?.role || []).join(',').includes('SUPER_ADMIN');

const fail = (res, error, what) => {
  if (error instanceof approvals.BillingApprovalError) return res.status(error.statusCode).json({ message: error.message });
  console.error(`${what} error:`, error);
  return res.status(500).json({ message: `Failed to ${what}` });
};

// GET /api/billing-approvals?status=PENDING|DECIDED
exports.list = async (req, res) => {
  try {
    await approvals.sweep();
    const status = req.query.status === 'DECIDED' ? 'DECIDED' : 'PENDING';
    res.json({ status: 'success', data: await approvals.list(db, { status }) });
  } catch (error) { fail(res, error, 'load the charges to approve'); }
};

// GET /api/billing-approvals/count — the sidebar badge.
exports.count = async (req, res) => {
  try {
    await approvals.sweep();
    res.json({ status: 'success', data: { pending: await approvals.countPending(db) } });
  } catch (error) { fail(res, error, 'count the charges to approve'); }
};

const decide = (action, actionType, what) => async (req, res) => {
  if (!uuidRegex.test(req.params.id)) return res.status(400).json({ message: 'Invalid id' });
  const note = String(req.body?.note || '').trim().slice(0, 500) || null;
  let client;
  try {
    client = await db.pool.connect();
    await client.query('BEGIN');
    const out = await approvals[action](client, req.params.id, { userId: req.user.user_id, isSuperAdmin: isSuperAdmin(req.user), note });
    await client.query('COMMIT');
    const { row, invoice, paid_from_wallet } = out;
    logActivity({
      actorUserId: req.user.user_id, actorRole: req.user.role, actionType, entityType: 'QUOTATION', entityId: String(row.quote_id),
      details: { kind: row.kind, booking_id: row.booking_id, client_id: row.client_id, amount: Number(row.amount), invoice_code: invoice?.invoice_code || null, paid_from_wallet: paid_from_wallet || 0, note },
    }).catch((err) => console.error('Activity log failed:', err));
    return res.json({ status: 'success', data: { invoice_code: invoice?.invoice_code || null, paid_from_wallet: paid_from_wallet || 0 } });
  } catch (error) {
    if (client) await client.query('ROLLBACK').catch(() => {});
    return fail(res, error, what);
  } finally {
    client?.release();
  }
};

exports.approve = decide('approve', 'BILLING_APPROVAL_APPROVED', 'approve the charge');
exports.reject = decide('reject', 'BILLING_APPROVAL_REJECTED', 'reject the charge');
