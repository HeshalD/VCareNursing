const express = require('express');
const router = express.Router();
const { protect, requirePermission, userHasPermission } = require('../middleware/authMiddleware');
const ctrl = require('../controllers/recruiterController');

/**
 * Recruiter crediting routes.
 * Recruiters are internal_staff. Each staff member is credited to one recruiter;
 * switching the recruiter moves the credit (see services/recruiterService.js).
 */

router.use(protect);

// Recruiter directory + aggregates
router.get('/', requirePermission('VIEW_RECRUITERS'), ctrl.listRecruiters);

// Dropdown names, for anyone who can add staff, approve applications or change a recruiter
router.get('/options', async (req, res, next) => {
  try {
    for (const key of ['STAFF_PROXY_CREATE', 'APPLICATION_ACCEPT', 'RECRUITER_CREDIT', 'VIEW_RECRUITERS']) {
      if (await userHasPermission(req.user, key)) return next();
    }
    return res.status(403).json({ message: 'Permission Denied: You do not have access to this action.' });
  } catch (err) {
    return next(err);
  }
}, ctrl.listRecruiterOptions);

// One recruiter and their recruits
router.get('/:recruiter_id/staff', requirePermission('VIEW_RECRUITERS'), ctrl.getRecruiterStaff);

// Per-staff current/origin/history
router.get('/staff/:staff_profile_id', requirePermission('VIEW_RECRUITERS'), ctrl.getStaffRecruiterHandler);

// Credit (first recruiter) and switch (moves the credit)
router.post('/staff/:staff_profile_id/credit', requirePermission('RECRUITER_CREDIT'), ctrl.creditHandler);
router.put('/staff/:staff_profile_id/switch', requirePermission('RECRUITER_CREDIT'), ctrl.switchHandler);

module.exports = router;
