const express = require('express');
const router = express.Router();
const { protect, requirePermission } = require('../middleware/authMiddleware');
const ctrl = require('../controllers/billingApprovalController');

router.use(protect, requirePermission('BILLING_APPROVE'));
router.get('/', ctrl.list);
router.get('/count', ctrl.count);
router.post('/:id/approve', ctrl.approve);
router.post('/:id/reject', ctrl.reject);

module.exports = router;
