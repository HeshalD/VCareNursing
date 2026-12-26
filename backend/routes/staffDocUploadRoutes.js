const express = require('express');
const router = express.Router();
const c = require('../controllers/staffDocUploadController');
const { uploadCompliancePages } = require('../middleware/uploadMiddleware');
const { protect, requirePermission, userHasPermission } = require('../middleware/authMiddleware');

// Viewing compliance documents: from Worker Verifications or the staff detail page.
const canViewComplianceDocs = async (req, res, next) => {
  try {
    const allowed = await userHasPermission(req.user, 'VIEW_WORKER_VERIFICATIONS')
      || await userHasPermission(req.user, 'VIEW_USER_MANAGEMENT');
    if (!allowed) return res.status(403).json({ message: 'Permission Denied: You do not have access to this action.' });
    next();
  } catch (err) {
    console.error('canViewComplianceDocs error:', err);
    res.status(500).json({ message: 'Internal server error' });
  }
};

// Admin: send WhatsApp document upload request to an accepted applicant
router.post(
  '/applications/:applicationId/send-document-request',
  protect,
  requirePermission('STAFF_DOC_SEND_REQUEST'),
  c.sendDocumentRequest
);

// ── Multi-page compliance documents (Grama Niladhari / Police report) ─────────
// :docType is GRAMA_NILADHARI or POLICE_REPORT. Uploads use the multipart field "files"
// (up to 5 files, PDF/JPG/PNG, 10 MB each; at most 5 live pages per document).

// Public (no auth): applicant, right after OTP verification, while the application is PENDING.
router.get('/application-docs/:applicationId', c.getComplianceDocs('applicant'));
router.put('/application-docs/:applicationId/bank', c.saveBankDetails('applicant'));
router.post('/application-docs/:applicationId/:docType/pages', c.precheckAddPages('applicant'), uploadCompliancePages, c.addCompliancePages('applicant'));
router.delete('/application-docs/:applicationId/pages/:pageId', c.deleteCompliancePage('applicant'));
router.put('/application-docs/:applicationId/:docType/order', c.reorderCompliancePages('applicant'));

// Public (no auth): staff member via the doc_upload_token link sent on WhatsApp.
router.get('/doc-upload/:token', c.getComplianceDocs('staff'));
router.put('/doc-upload/:token/bank', c.saveBankDetails('staff'));
router.post('/doc-upload/:token/:docType/pages', c.precheckAddPages('staff'), uploadCompliancePages, c.addCompliancePages('staff'));
router.delete('/doc-upload/:token/pages/:pageId', c.deleteCompliancePage('staff'));
router.put('/doc-upload/:token/:docType/order', c.reorderCompliancePages('staff'));

// Admin: :ownerKind is "application" (before acceptance) or "staff" (staff profile).
router.get('/compliance/:ownerKind/:ownerId', protect, canViewComplianceDocs, c.getComplianceDocs('admin'));
// Bank routes are registered before the :docType routes so "bank" is never read as a document type.
router.put('/compliance/:ownerKind/:ownerId/bank', protect, requirePermission('STAFF_EDIT_BANK_ACCOUNT'), c.saveBankDetails('admin'));
router.post('/compliance/:ownerKind/:ownerId/bank/verify', protect, requirePermission('STAFF_EDIT_BANK_ACCOUNT'), c.verifyBankDetails);
router.post('/compliance/:ownerKind/:ownerId/:docType/pages', protect, requirePermission('STAFF_DOC_ADMIN_UPLOAD'), c.precheckAddPages('admin'), uploadCompliancePages, c.addCompliancePages('admin'));
router.delete('/compliance/:ownerKind/:ownerId/pages/:pageId', protect, requirePermission('STAFF_DOC_ADMIN_UPLOAD'), c.deleteCompliancePage('admin'));
router.put('/compliance/:ownerKind/:ownerId/:docType/order', protect, requirePermission('STAFF_DOC_ADMIN_UPLOAD'), c.reorderCompliancePages('admin'));
router.post('/compliance/:ownerKind/:ownerId/:docType/verify', protect, requirePermission('STAFF_DOC_VERIFY'), c.verifyComplianceDoc);
router.post('/compliance/:ownerKind/:ownerId/:docType/reject', protect, requirePermission('STAFF_DOC_VERIFY'), c.rejectComplianceDoc);

module.exports = router;
