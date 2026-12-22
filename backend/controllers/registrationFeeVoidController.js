// Voiding a client's registration fee (permission CLIENT_VOID_REG_FEE). Rules: services/registrationFeeVoid.js
const db = require('../config/db');
const { logActivity } = require('../utils/activityLogger');
const { listFees, voidRegistrationFee, voidDuplicateInvoice } = require('../services/registrationFeeVoid');

const getActor = async (req) => {
  const r = await db.query(`SELECT COALESCE((SELECT full_name FROM staff_profiles WHERE user_id = $1 LIMIT 1),
                     (SELECT full_name FROM internal_staff WHERE user_id = $1 LIMIT 1)) AS full_name`, [req.user.user_id]);
  const raw = Array.isArray(req.user.role) ? req.user.role[0] : req.user.role;
  return {
    user_id: req.user.user_id,
    name: r.rows[0]?.full_name || 'Admin',
    role: String(raw || 'ADMIN').replace(/\{|\}/g, '').split(',')[0].trim(),
  };
};

const sendError = (res, err, doing) => {
  if (err.statusCode) return res.status(err.statusCode).json({ status: 'error', message: err.message });
  console.error(`Registration fee void error (${doing}):`, err);
  return res.status(500).json({ status: 'error', message: `Failed to ${doing}.` });
};

const argsFrom = (req, actor) => ({
  clientId: req.params.client_id,
  feeKey: req.body.fee_key,
  feeFingerprint: String(req.body.fingerprint ?? ''),
  moneyAction: req.body.money_action || null,
  refund: {
    payment_method: req.body.refund?.payment_method || null,
    bank_account_id: req.body.refund?.bank_account_id || null,
    reference: String(req.body.refund?.reference || '').trim() || null,
  },
  reason: req.body.reason,
  actor,
});

// scope 'INVOICE' voids one duplicate invoice document; otherwise the whole fee.
const run = (req, args, dryRun) => (req.body.scope === 'INVOICE'
  ? voidDuplicateInvoice({ clientId: args.clientId, invoiceId: req.body.invoice_id, reason: args.reason, actor: args.actor, dryRun })
  : voidRegistrationFee({ ...args, dryRun }));

/** @route GET /api/client/:client_id/voidable-reg-fees */
exports.getVoidableFees = async (req, res) => {
  try {
    res.status(200).json({ status: 'success', data: await listFees(req.params.client_id) });
  } catch (err) { sendError(res, err, 'load the registration fees'); }
};

/** @route POST /api/client/:client_id/void-reg-fee/preview — same work as the void, rolled back */
exports.previewVoid = async (req, res) => {
  try {
    const args = argsFrom(req, await getActor(req));
    // The preview is shown before the reason is typed.
    const reason = String(args.reason || '').trim().length >= 5 ? args.reason : 'Preview only';
    const data = await run(req, { ...args, reason }, true);
    res.status(200).json({ status: 'success', data });
  } catch (err) { sendError(res, err, 'preview the void'); }
};

/** @route POST /api/client/:client_id/void-reg-fee */
exports.voidFee = async (req, res) => {
  try {
    const actor = await getActor(req);
    const args = argsFrom(req, actor);
    const data = await run(req, args, false);
    logActivity({
      actorUserId: actor.user_id, actorName: actor.name, actorRole: actor.role,
      actionType: 'REG_FEE_VOIDED', entityType: 'CLIENT', entityId: String(args.clientId),
      details: {
        void_id: data.void_id, scope: data.scope || 'FEE', amount: data.amount, invoice_codes: data.invoice_codes, money_action: data.money_action,
        previous_status: data.previous_status, new_status: data.new_status, reason: String(args.reason).trim(),
      },
    }).catch((e) => console.error('Activity log failed (void reg fee):', e.message));
    res.status(200).json({ status: 'success', message: 'Registration fee voided.', data });
  } catch (err) { sendError(res, err, 'void the registration fee'); }
};
