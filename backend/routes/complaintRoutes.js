const express = require('express');
const router = express.Router();
const ctrl = require('../controllers/complaintController');
const { protect, restrictTo, requirePermission } = require('../middleware/authMiddleware');
const { uploadComplaintFiles } = require('../middleware/uploadMiddleware');

// Multer errors (wrong type, too big, too many) → 400 with a readable message.
const withFiles = (req, res, next) => uploadComplaintFiles(req, res, (err) => {
  if (!err) return next();
  const tooMany = err.code === 'LIMIT_FILE_COUNT' || (err.code === 'LIMIT_UNEXPECTED_FILE' && err.field === 'files');
  const msg = err.code === 'LIMIT_FILE_SIZE' ? 'Each file must be 10 MB or smaller.'
    : tooMany ? 'You can attach up to 5 files.'
      : err.code === 'LIMIT_UNEXPECTED_FILE' ? `Unexpected upload field: ${err.field}`
        : err.message || 'File upload failed.';
  res.status(400).json({ status: 'error', message: msg });
});

router.use(protect);

// ── Client portal (scoped to the caller's own client profile in the controller) ──
router.get('/link-options', restrictTo('CLIENT'), ctrl.getLinkOptions);
router.post('/', restrictTo('CLIENT'), withFiles, ctrl.createClientComplaint);
router.get('/mine', restrictTo('CLIENT'), ctrl.listMyComplaints);
router.get('/mine/:code', restrictTo('CLIENT'), ctrl.getMyComplaint);
router.post('/mine/:code/messages', restrictTo('CLIENT'), withFiles, ctrl.clientReply);
router.post('/mine/:code/confirm', restrictTo('CLIENT'), ctrl.clientConfirm);
router.post('/mine/:code/reopen', restrictTo('CLIENT'), ctrl.clientReopen);

// ── Admin ──
router.get('/admin/summary', requirePermission('VIEW_COMPLAINTS'), ctrl.adminSummary);
router.get('/admin/settings', requirePermission('VIEW_COMPLAINTS'), ctrl.getSettings);
router.put('/admin/settings', restrictTo('SUPER_ADMIN'), ctrl.updateSettings);
router.get('/admin/link-options/:clientId', requirePermission('VIEW_COMPLAINTS'), ctrl.adminLinkOptions);
router.get('/admin/staff/:kind/:id', requirePermission('VIEW_COMPLAINTS'), ctrl.staffComplaints);
router.post('/admin/staff/:kind/:id/warnings', requirePermission('STAFF_ISSUE_WARNING'), ctrl.issueWarning);
router.get('/admin', requirePermission('VIEW_COMPLAINTS'), ctrl.adminList);
router.post('/admin', requirePermission('COMPLAINT_CREATE_ON_BEHALF'), withFiles, ctrl.adminCreate);
router.get('/admin/:id', requirePermission('VIEW_COMPLAINTS'), ctrl.adminGet);
router.patch('/admin/:id', requirePermission('COMPLAINT_RESOLVE'), ctrl.adminUpdate);
router.patch('/admin/:id/assign', requirePermission('VIEW_COMPLAINTS'), ctrl.adminAssign); // finer check in controller
router.post('/admin/:id/messages', requirePermission('COMPLAINT_RESOLVE'), withFiles, ctrl.adminMessage);
router.post('/admin/:id/escalate', requirePermission('COMPLAINT_ESCALATE'), ctrl.adminEscalate);
router.post('/admin/:id/resolve', requirePermission('COMPLAINT_RESOLVE'), ctrl.adminResolve);
router.post('/admin/:id/reject', requirePermission('COMPLAINT_RESOLVE'), ctrl.adminReject);
router.post('/admin/:id/actions', requirePermission('COMPLAINT_RESOLVE'), ctrl.adminAddAction);
router.post('/admin/:id/goodwill-credit', requirePermission('COMPLAINT_GOODWILL_CREDIT'), ctrl.adminGoodwillCredit);

module.exports = router;
