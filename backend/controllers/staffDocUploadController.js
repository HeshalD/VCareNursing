const db = require('../config/db');
const { sendDocumentUploadRequest } = require('../utils/metaWhatsapp');
const { logActivity } = require('../utils/activityLogger');

function extractActorRole(role) {
  const raw = Array.isArray(role) ? role[0] : role;
  return typeof raw === 'string' ? raw.replace(/\{|\}/g, '').split(',')[0].trim() : String(raw);
}

async function getActorName(userId) {
  const result = await db.query('SELECT full_name FROM staff_profiles WHERE user_id = $1', [userId]);
  return result.rows[0]?.full_name || 'Admin';
}

// Admin: send WhatsApp document upload request to an accepted applicant.
// Records doc_request_sent_at on staff_profiles. Can be re-sent (no 409 guard).
exports.sendDocumentRequest = async (req, res) => {
  const { applicationId } = req.params;

  try {
    // Fetch application + linked staff profile via mobile number
    const appResult = await db.query(
      `SELECT sa.full_name, sa.mobile_number, sa.status,
              sp.staff_profile_id, sp.doc_upload_token
       FROM staff_applications sa
       LEFT JOIN users u ON u.mobile_number = sa.mobile_number
       LEFT JOIN staff_profiles sp ON sp.user_id = u.user_id
       WHERE sa.application_id = $1`,
      [applicationId]
    );

    if (appResult.rows.length === 0) {
      return res.status(404).json({ message: 'Application not found.' });
    }

    const app = appResult.rows[0];

    if (app.status !== 'ACCEPTED') {
      return res.status(400).json({ message: 'Document requests can only be sent for accepted applications.' });
    }

    if (!app.mobile_number) {
      return res.status(400).json({ message: 'This applicant does not have a mobile number on file.' });
    }

    if (!app.staff_profile_id || !app.doc_upload_token) {
      return res.status(400).json({ message: 'Staff profile not found for this application.' });
    }

    await sendDocumentUploadRequest(app.mobile_number, app.full_name, app.doc_upload_token);

    const updated = await db.query(
      `UPDATE staff_profiles SET doc_request_sent_at = CURRENT_TIMESTAMP
       WHERE staff_profile_id = $1 RETURNING doc_request_sent_at`,
      [app.staff_profile_id]
    );

    try {
      const actorName = await getActorName(req.user.user_id);
      await logActivity({
        actorUserId: req.user.user_id,
        actorName,
        actorRole: extractActorRole(req.user.role),
        actionType: 'DOC_REQUEST_SENT',
        entityType: 'STAFF_APPLICATION',
        entityId: String(applicationId),
        details: { applicant_name: app.full_name, mobile_number: app.mobile_number },
      });
    } catch (logErr) {
      console.error('Activity log failed (send doc request):', logErr.message);
    }

    res.status(200).json({
      status: 'success',
      message: `Document upload request sent to ${app.full_name} on WhatsApp.`,
      doc_request_sent_at: updated.rows[0].doc_request_sent_at,
    });
  } catch (error) {
    console.error('Send Document Request Error:', error.response?.data || error.message);
    res.status(500).json({ message: 'Failed to send the document request via WhatsApp.', error: error.message });
  }
};

// Admin: send WhatsApp document upload request, looked up by staff_profile_id
// instead of application_id — used from the staff detail page (Documents tab).
exports.sendDocumentRequestByStaffId = async (req, res) => {
  const { staff_profile_id } = req.params;

  try {
    const staffRes = await db.query(
      `SELECT sp.full_name, sp.doc_upload_token, u.mobile_number
       FROM staff_profiles sp
       JOIN users u ON sp.user_id = u.user_id
       WHERE sp.staff_profile_id = $1`,
      [staff_profile_id]
    );

    if (staffRes.rows.length === 0) {
      return res.status(404).json({ message: 'Staff member not found.' });
    }

    const { full_name, doc_upload_token, mobile_number } = staffRes.rows[0];

    if (!mobile_number) {
      return res.status(400).json({ message: 'This staff member does not have a mobile number on file.' });
    }

    if (!doc_upload_token) {
      return res.status(400).json({ message: 'This staff member does not have a document upload link.' });
    }

    await sendDocumentUploadRequest(mobile_number, full_name, doc_upload_token);

    const updated = await db.query(
      `UPDATE staff_profiles SET doc_request_sent_at = CURRENT_TIMESTAMP
       WHERE staff_profile_id = $1 RETURNING doc_request_sent_at`,
      [staff_profile_id]
    );

    try {
      const actorName = await getActorName(req.user.user_id);
      await logActivity({
        actorUserId: req.user.user_id,
        actorName,
        actorRole: extractActorRole(req.user.role),
        actionType: 'DOC_REQUEST_SENT',
        entityType: 'STAFF_PROFILE',
        entityId: String(staff_profile_id),
        details: { applicant_name: full_name, mobile_number },
      });
    } catch (logErr) {
      console.error('Activity log failed (send doc request):', logErr.message);
    }

    res.status(200).json({
      status: 'success',
      message: `Document upload request sent to ${full_name} on WhatsApp.`,
      doc_request_sent_at: updated.rows[0].doc_request_sent_at,
    });
  } catch (error) {
    console.error('Send Document Request (by staff id) Error:', error.response?.data || error.message);
    res.status(500).json({ message: 'Failed to send the document request via WhatsApp.', error: error.message });
  }
};


// ── Multi-page compliance documents (Grama Niladhari / Police report) ─────────
// Three entry points share the same handlers (services/complianceDocs.js):
//   applicant  /api/staff/application-docs/:applicationId   public, phone-verified PENDING application
//   staff      /api/staff/doc-upload/:token                  public, doc_upload_token from WhatsApp
//   admin      /api/staff/compliance/:ownerKind/:ownerId     protected (ownerKind: application | staff)

const compliance = require('../services/complianceDocs');
const onboardingBank = require('../services/onboardingBank');
const { resolveActorName } = require('../utils/activityLogger');
const { sendComplianceDocRejected } = require('../utils/metaWhatsapp');

const sendError = (res, err, context) => {
  if (err instanceof compliance.ComplianceError) {
    return res.status(err.status).json({ message: err.message, code: err.code });
  }
  console.error(`${context} Error:`, err.message);
  return res.status(500).json({ message: 'Something went wrong. Please try again.' });
};

const resolvers = {
  applicant: (req) => compliance.ownerFromApplicant(req.params.applicationId),
  staff: (req) => compliance.ownerFromToken(req.params.token),
  admin: (req) => compliance.ownerFromAdmin(req.params.ownerKind, req.params.ownerId),
};

const actorFor = async (mode, req, owner) => {
  if (mode === 'applicant') return { kind: 'APPLICANT', userId: null, name: owner.name, role: 'APPLICANT' };
  if (mode === 'staff') return { kind: 'STAFF', userId: null, name: owner.name, role: 'STAFF' };
  let name = 'Admin';
  try { name = (await resolveActorName(req.user.user_id)) || 'Admin'; } catch { /* keep default */ }
  return { kind: 'ADMIN', userId: req.user.user_id, name, role: extractActorRole(req.user.role) };
};

const logComplianceActivity = async (actor, owner, actionType, details) => {
  try {
    await logActivity({
      actorUserId: actor.userId,
      actorName: actor.name,
      actorRole: actor.role,
      actionType,
      entityType: owner.kind === 'application' ? 'STAFF_APPLICATION' : 'STAFF_PROFILE',
      entityId: String(owner.id),
      details: { staff_name: owner.name, ...details },
    });
  } catch (logErr) {
    console.error(`Activity log failed (${actionType}):`, logErr.message);
  }
};

const docLabel = (docType) => compliance.DOC_TYPES[docType]?.label || docType;

const responseBody = async (mode, owner) => {
  const documents = await compliance.listDocuments(owner, { includeDeleted: mode === 'admin' });
  const bank = await onboardingBank.getBank(owner, { kind: mode === 'admin' ? 'ADMIN' : 'PUBLIC' });
  return {
    status: 'success',
    data: {
      owner: { kind: owner.kind, name: owner.name, application_status: owner.applicationStatus || null },
      documents,
      bank,
      max_pages: compliance.MAX_PAGES,
    },
  };
};

// GET: owner name + both documents with their pages.
exports.getComplianceDocs = (mode) => async (req, res) => {
  try {
    const owner = await resolvers[mode](req);
    res.status(200).json(await responseBody(mode, owner));
  } catch (err) {
    sendError(res, err, `Get compliance docs (${mode})`);
  }
};

// Runs before multer so a locked or full document is refused before any file reaches S3.
exports.precheckAddPages = (mode) => async (req, res, next) => {
  try {
    const owner = await resolvers[mode](req);
    const actor = await actorFor(mode, req, owner);
    await compliance.assertCanAddPages(owner, req.params.docType, actor);
    req.complianceOwner = owner;
    req.complianceActor = actor;
    next();
  } catch (err) {
    sendError(res, err, `Precheck compliance upload (${mode})`);
  }
};

exports.addCompliancePages = (mode) => async (req, res) => {
  try {
    const owner = req.complianceOwner;
    const actor = req.complianceActor;
    const docType = compliance.assertDocType(req.params.docType);
    const files = req.files || [];
    await compliance.addPages(owner, docType, files, actor);
    await logComplianceActivity(actor, owner, 'COMPLIANCE_DOC_PAGES_ADDED', {
      document: docLabel(docType), pages_added: files.length, uploaded_by: actor.kind,
    });
    res.status(200).json(await responseBody(mode, owner));
  } catch (err) {
    sendError(res, err, `Add compliance pages (${mode})`);
  }
};

exports.deleteCompliancePage = (mode) => async (req, res) => {
  try {
    const owner = await resolvers[mode](req);
    const actor = await actorFor(mode, req, owner);
    const out = await compliance.deletePage(owner, req.params.pageId, actor);
    await logComplianceActivity(actor, owner, 'COMPLIANCE_DOC_PAGE_DELETED', {
      document: docLabel(out.doc_type), page_id: req.params.pageId, pages_left: out.remaining, deleted_by: actor.kind,
    });
    res.status(200).json(await responseBody(mode, owner));
  } catch (err) {
    sendError(res, err, `Delete compliance page (${mode})`);
  }
};

exports.reorderCompliancePages = (mode) => async (req, res) => {
  try {
    const owner = await resolvers[mode](req);
    const actor = await actorFor(mode, req, owner);
    const out = await compliance.reorderPages(owner, req.params.docType, req.body?.page_ids, actor);
    await logComplianceActivity(actor, owner, 'COMPLIANCE_DOC_PAGES_REORDERED', {
      document: docLabel(out.doc_type), reordered_by: actor.kind,
    });
    res.status(200).json(await responseBody(mode, owner));
  } catch (err) {
    sendError(res, err, `Reorder compliance pages (${mode})`);
  }
};

// Admin only.
exports.verifyComplianceDoc = async (req, res) => {
  try {
    const owner = await resolvers.admin(req);
    const actor = await actorFor('admin', req, owner);
    const out = await compliance.verifyDocument(owner, req.params.docType, actor);
    await logComplianceActivity(actor, owner, 'COMPLIANCE_DOC_VERIFIED', {
      document: docLabel(out.doc_type), previous_status: out.previous_status,
    });
    res.status(200).json(await responseBody('admin', owner));
  } catch (err) {
    sendError(res, err, 'Verify compliance doc');
  }
};

// Admin only. Sends the "document rejected" WhatsApp once Meta has approved the
// template (STAFF_DOC_REJECTED_WA_APPROVED=true); until then the reason is only
// shown on the upload page and staff dashboard.
exports.rejectComplianceDoc = async (req, res) => {
  try {
    const owner = await resolvers.admin(req);
    const actor = await actorFor('admin', req, owner);
    const out = await compliance.rejectDocument(owner, req.params.docType, req.body?.reason, actor);

    let whatsapp = 'disabled';
    if (process.env.STAFF_DOC_REJECTED_WA_APPROVED === 'true' && owner.mobile) {
      const linkSuffix = owner.kind === 'staff'
        ? (owner.docUploadToken ? `staff/documents/${owner.docUploadToken}` : null)
        : `apply/documents/${owner.id}`;
      if (linkSuffix) {
        try {
          const r = await sendComplianceDocRejected(owner.mobile, owner.name, docLabel(out.doc_type), out.reason, linkSuffix);
          whatsapp = r?.blocked ? 'blocked' : 'sent';
        } catch (waErr) {
          whatsapp = 'failed';
          console.error('Compliance doc rejected WhatsApp failed:', waErr.response?.data || waErr.message);
        }
      }
    }

    await logComplianceActivity(actor, owner, 'COMPLIANCE_DOC_REJECTED', {
      document: docLabel(out.doc_type), reason: out.reason, previous_status: out.previous_status, whatsapp,
    });
    const body = await responseBody('admin', owner);
    body.whatsapp = whatsapp;
    res.status(200).json(body);
  } catch (err) {
    sendError(res, err, 'Reject compliance doc');
  }
};

// ── Bank details on the upload page ──────────────────────────────────────────

const BANK_FIELD_LABELS = {
  account_holder_name: 'account holder', bank_name: 'bank', branch_name: 'branch',
  branch_code: 'branch code', account_number: 'account number',
};

// PUT: applicant / staff / admin save. Responds with the same body as GET.
exports.saveBankDetails = (mode) => async (req, res) => {
  try {
    const owner = await resolvers[mode](req);
    const actor = await actorFor(mode, req, owner);
    const out = await onboardingBank.saveBank(owner, req.body || {}, actor);
    if (out.created || out.changed.length) {
      await logComplianceActivity(actor, owner, out.created ? 'ONBOARDING_BANK_DETAILS_ADDED' : 'ONBOARDING_BANK_DETAILS_UPDATED', {
        changed_fields: out.changed.map((k) => BANK_FIELD_LABELS[k] || k).join(', '),
        saved_by: actor.kind,
        ...(out.wasVerified ? { verification_cleared: true } : {}),
      });
    }
    res.status(200).json(await responseBody(mode, owner));
  } catch (err) {
    sendError(res, err, `Save bank details (${mode})`);
  }
};

// POST (admin): mark the bank details verified. For a staff owner the body may name
// staff_bank_account_id; otherwise the latest active account is used.
exports.verifyBankDetails = async (req, res) => {
  try {
    const owner = await resolvers.admin(req);
    const actor = await actorFor('admin', req, owner);
    const out = await onboardingBank.verifyBank(owner, actor, req.body?.staff_bank_account_id || null);
    await logComplianceActivity(actor, owner, 'ONBOARDING_BANK_DETAILS_VERIFIED', {
      account: out.account_number_masked,
    });
    res.status(200).json(await responseBody('admin', owner));
  } catch (err) {
    sendError(res, err, 'Verify bank details');
  }
};
