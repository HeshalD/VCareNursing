const express = require('express');
const router = express.Router();
const c = require('../controllers/staffReviewController');
const { protect, requirePermission } = require('../middleware/authMiddleware');

// Public routes (no authentication required)
router.get('/statistics', c.getReviewStatistics);
router.get('/staff/:staff_id', c.getReviewsByStaffId);

router.use(protect);

// Admin routes — declared before the /:review_id routes so fixed paths are
// never swallowed by the param route.
router.get('/admin/slots', requirePermission('VIEW_STAFF_REVIEWS'), c.getReviewSlots);
router.get('/admin/slots/:booking_id/:staff_profile_id/requests', requirePermission('VIEW_STAFF_REVIEWS'), c.getSlotRequests);
router.post('/admin/requests', requirePermission('REVIEW_SEND_REQUEST'), c.sendReviewRequests);
router.get('/admin/reviewable/:client_id', requirePermission('VIEW_STAFF_REVIEWS'), c.getReviewableBookingsForClient);
router.get('/admin/bookings/:client_id', requirePermission('VIEW_STAFF_REVIEWS'), c.getClientBookingsForAdmin);
router.get('/admin/booking/:booking_id/staff', requirePermission('VIEW_STAFF_REVIEWS'), c.getBookingStaffForReview);
router.post('/admin/create', requirePermission('REVIEW_ADMIN_CREATE'), c.adminCreateReview);
router.patch('/admin/:review_id/approve', requirePermission('REVIEW_APPROVE'), c.approveReview);
router.patch('/admin/:review_id/reject', requirePermission('REVIEW_APPROVE'), c.rejectReview);
router.patch('/admin/:review_id/complaint', requirePermission('COMPLAINT_CREATE_ON_BEHALF'), c.linkFollowUpComplaint);
router.patch('/admin/:review_id', requirePermission('REVIEW_EDIT'), c.adminEditReview);
router.delete('/admin/:review_id', requirePermission('REVIEW_DELETE'), c.adminDeleteReview);
router.patch('/:review_id/visibility', requirePermission('REVIEW_TOGGLE_VISIBILITY'), c.toggleReviewVisibility);
router.get('/', requirePermission('VIEW_STAFF_REVIEWS'), c.getAllReviews);

// Client routes
router.post('/', c.createReview);
router.get('/reviewable', c.getReviewableBookings);
router.get('/client/:client_id', c.getReviewsByClientId);
router.get('/:review_id', c.getReviewById);
router.put('/:review_id', c.updateReview);
router.delete('/:review_id', c.deleteReview);

module.exports = router;
