const express = require('express');
const router = express.Router();
const { attachRegisterSession } = require('../middleware/registerSession');
const bookingController = require('../controllers/bookingController');
const paymentTrackingController = require('../controllers/paymentTrackingController');
const bookingNotesController = require('../controllers/bookingNotesController');
const dailyAttendanceController = require('../controllers/dailyAttendanceController');
const closedBookingController = require('../controllers/closedBookingController');
const dailyDraftController = require('../controllers/dailyDraftController');
const shiftPatternController = require('../controllers/shiftPatternController');
const { protect, restrictTo, attachSalesScope, requireOwnSalesRecord, requireOwnCoordinatorRecord, requirePermission } = require('../middleware/authMiddleware');
const coordinatorLock = requireOwnCoordinatorRecord('booking_id', 'bookings');
const { complaintLink, describers: cl } = require('../middleware/complaintLink');
const { upload } = require('../config/cloudinaryConfig');

router.post(
    '/admin-direct',
    protect,
    requirePermission('BOOKING_CREATE_DIRECT'),
    bookingController.adminDirectBooking
);

/**
 * @route   POST /api/bookings/convert
 * @desc    Phase 3: Verify payment and convert Lead to permanent Client/Patient/Booking
 * @access  Private (Admin/Coordinator)
 */
router.post(
    '/convert',
    protect,
    requirePermission('BOOKING_CONVERT_FROM_LEAD'),
    bookingController.uploadPaymentSlip,
    bookingController.convertToBooking
);

router.get('/',protect,
    requirePermission('VIEW_BOOKINGS'),
    attachSalesScope,
    bookingController.getAllBookings
);

router.get('/active-bookings', protect,
    requirePermission('VIEW_BOOKINGS'),
    bookingController.getActiveBookings);

// Past service days on any booking with no pay or invoice decision. Before '/:booking_id' routes.
router.get('/missed-days', protect, requirePermission('VIEW_BOOKINGS'), closedBookingController.listMissedDays);

router.get(
    '/:booking_id/admin-detail',
    protect,
    requirePermission('VIEW_BOOKINGS'),
    requireOwnSalesRecord('booking_id', 'booking_salesperson_assignments'),
    bookingController.getAdminBookingDetail
);

router.get(
    '/:booking_id/termination-requests',
    protect,
    requirePermission('VIEW_TERMINATION_REQUESTS'),
    bookingController.getBookingTerminationRequests
);

router.get(
    '/:booking_id/invoice-breakdown',
    protect,
    requirePermission('VIEW_BOOKINGS'),
    bookingController.getBookingInvoiceBreakdown
);

router.get(
    '/:booking_id/staff-allocation-history',
    protect,
    requirePermission('VIEW_BOOKINGS'),
    bookingController.getBookingStaffAllocationHistory
);

router.post(
    '/:booking_id/complete',
    protect,
    requirePermission('BOOKING_COMPLETE'),
    bookingController.completeBooking
);

router.post(
    '/:booking_id/admin-terminate',
    protect,
    requirePermission('BOOKING_TERMINATE'),
    complaintLink('BOOKING_TERMINATE', cl.terminate),
    bookingController.adminTerminateBooking
);

router.post(
    '/:booking_id/pause',
    protect,
    requirePermission('BOOKING_PAUSE'),
    complaintLink('BOOKING_PAUSE', cl.pause),
    bookingController.pauseBooking
);

router.post(
    '/:booking_id/resume',
    protect,
    requirePermission('BOOKING_RESUME'),
    complaintLink('BOOKING_RESUME', cl.resume),
    bookingController.resumeBooking
);

// LIVE_IN: resume a paused booking straight onto a staff member — past, today or
// a future start date (future = SCHEDULED to start). See resumeWithStaff.
router.post(
    '/:booking_id/resume-with-staff',
    protect,
    requirePermission('BOOKING_RESUME'),
    complaintLink('BOOKING_RESUME', cl.resume),
    bookingController.resumeWithStaff
);

router.get(
    '/:booking_id/pauses',
    protect,
    requirePermission('VIEW_BOOKINGS'),
    bookingController.getBookingPauses
);

router.get(
    '/:booking_id/invoice-progress',
    protect,
    requirePermission('VIEW_BOOKINGS'),
    paymentTrackingController.getBookingInvoiceProgress
);

router.post(
    '/:booking_id/record-payment',
    protect,
    requirePermission('BOOKING_RECORD_PAYMENT'),
    upload.single('payment_slip'),
    attachRegisterSession,
    paymentTrackingController.recordBookingPayment
);

router.post(
    '/:booking_id/wallet-payoff',
    protect,
    requirePermission('BOOKING_WALLET_PAYOFF'),
    paymentTrackingController.walletPayoffBooking
);

router.get(
    '/:booking_id/payments',
    protect,
    requirePermission('VIEW_BOOKINGS'),
    paymentTrackingController.getPaymentsByBooking
);

router.get('/:booking_id', protect,  
    bookingController.getByBookingID);

// Client-specific routes
router.get('/client/:client_id', protect, bookingController.getClientBookings);
router.get(
    '/client/:client_id/overdue-bookings',
    protect,
    requirePermission('VIEW_BOOKINGS'),
    paymentTrackingController.getClientOverdueBookings
);

// Staff-specific routes
router.get('/staff/:staff_id', protect, bookingController.getStaffBookings);

router.post(
    '/terminate/:booking_id',
    protect,
    coordinatorLock,
    bookingController.requestTermination
);

// GET /api/admin/terminations/pending
router.get('/terminations/pending', protect, requirePermission('VIEW_TERMINATION_REQUESTS'), bookingController.getPendingTerminationRequests);

// GET /api/admin/terminations/history
router.get('/terminations/history', protect, requirePermission('VIEW_TERMINATION_REQUESTS'), bookingController.getTerminationHistory);

// POST /api/admin/terminations/:termination_id/approve
router.post('/terminations/approve/:termination_id', protect, requirePermission('TERMINATION_APPROVE'), bookingController.approveTerminationRequest);

// POST /api/admin/terminations/:termination_id/reject
router.post('/terminations/reject/:termination_id', protect, requirePermission('TERMINATION_REJECT'), bookingController.rejectTerminationRequest);

// POST /api/admin/terminations/:booking_id/force-stop
router.post(
    '/terminations/force-stop/:booking_id',
    protect,
    requirePermission('BOOKING_FORCE_STOP'),
    bookingController.forceStopBooking
);

router.patch('/:booking_id/extend', protect, requirePermission('BOOKING_EXTEND'), coordinatorLock, bookingController.extendBooking);

// Manual overdue flag/clear for SHIFT_BASED bookings (no automatic cron detection for this model)
router.post('/:booking_id/mark-overdue', protect, requirePermission('BOOKING_MARK_OVERDUE'), bookingController.markShiftBookingOverdue);
router.post('/:booking_id/resolve-overdue', protect, requirePermission('BOOKING_RESOLVE_OVERDUE'), bookingController.resolveShiftBookingOverdue);

// Deliberately NOT coordinator-locked: any holder of BOOKING_SWAP_STAFF may swap on
// any booking, since cover often has to be arranged when the coordinator isn't around.
router.post('/:booking_id/swap-staff', protect, requirePermission('BOOKING_SWAP_STAFF'), complaintLink('STAFF_SWAP', cl.swap), bookingController.swapStaff);
router.get('/:booking_id/swap-history', protect, requirePermission('VIEW_BOOKINGS'), bookingController.getSwapHistory);
// Closes the outgoing side of a swap once they've actually left — the only thing
// that ever ends an assignment left open by swapStaff. See its header comment.
router.patch('/:booking_id/assignments/:assignment_id/close-out', protect, requirePermission('BOOKING_SWAP_STAFF'), bookingController.closeStaffAssignment);
// Decides the first/last-day pay of an assignment that has already ended — the
// close-out route settles them inline when the admin is the one ending it, but a
// scheduled termination/completion runs overnight and leaves those days pending.
router.post('/:booking_id/assignments/:assignment_id/settle-boundary-pay', protect, requirePermission('ATTENDANCE_CONFIRM_SALARY'), bookingController.settleAssignmentBoundaryPay);
// Share a (replacement) staff member's profile with the booking's client on WhatsApp.
router.post('/:booking_id/send-staff-profile', protect, requirePermission('BOOKING_SEND_STAFF_PROFILE'), coordinatorLock, bookingController.sendStaffProfileToClient);

// Daily attendance (staff in/out time + manual salary confirmation)
router.get('/:booking_id/attendance', protect, requirePermission('VIEW_BOOKINGS'), dailyAttendanceController.getBookingAttendance);
router.get('/:booking_id/attendance/history', protect, requirePermission('VIEW_BOOKINGS'), dailyAttendanceController.getAttendanceHistory);
router.post('/:booking_id/attendance', protect, requirePermission('ATTENDANCE_RECORD'), dailyAttendanceController.upsertAttendance);
router.post('/:booking_id/attendance/absent', protect, requirePermission('ATTENDANCE_MARK_ABSENT'), dailyAttendanceController.markAbsent);
router.post('/:booking_id/attendance/absent-range', protect, requirePermission('ATTENDANCE_MARK_ABSENT'), dailyAttendanceController.markAbsentRange);
// Flat "present" mark for a non-boundary day — no in/out time captured.
router.post('/:booking_id/attendance/present', protect, requirePermission('ATTENDANCE_RECORD'), dailyAttendanceController.markPresent);
// Admin exception reasons (ON_LEAVE, LEFT_WITHOUT_NOTICE) — like Absent, but with a mandatory reason.
router.post('/:booking_id/attendance/exception', protect, requirePermission('ATTENDANCE_MARK_ABSENT'), dailyAttendanceController.markException);
// Set/edit just the in_time and/or out_time on one assignment's day (used by the
// staff-swap out/in time capture and by editing a past swap's recorded times).
router.patch('/:booking_id/attendance/time', protect, requirePermission('ATTENDANCE_RECORD'), complaintLink('ATTENDANCE_EDIT', cl.attendanceTime), dailyAttendanceController.setAttendanceTime);
router.post('/attendance/:attendance_id/confirm-salary', protect, requirePermission('ATTENDANCE_CONFIRM_SALARY'), dailyAttendanceController.confirmSalary);
// Revoke a wrongly auto-paid/invoiced LIVE_IN day.
router.post('/:booking_id/attendance/revoke-preview', protect, requirePermission('ATTENDANCE_REVOKE'), dailyAttendanceController.previewRevokeDays);
router.post('/:booking_id/attendance/revoke', protect, requirePermission('ATTENDANCE_REVOKE'), complaintLink('DAY_REVOKE', cl.revoke), dailyAttendanceController.revokeDays);
// Undo an accidental skip (salary or client invoice) — SKIPPED days only, no money
// moves. See services/reopenDecisions.js.
router.post('/:booking_id/attendance/:attendance_id/reopen', protect, requirePermission('ATTENDANCE_REOPEN_DAY'), dailyAttendanceController.reopenSalaryDay);
router.post('/:booking_id/invoices/day/:daily_invoice_id/reopen', protect, requirePermission('INVOICE_REOPEN_DAY'), dailyAttendanceController.reopenInvoiceDay);

// Correct the AMOUNT on a day that was already decided — distinct from revoking
// it (the day stays paid/invoiced; only the difference moves). See
// services/amountCorrections.js.
router.get('/:booking_id/corrections', protect, requirePermission('VIEW_BOOKINGS'), dailyAttendanceController.getBookingCorrections);
router.patch('/:booking_id/invoices/:service_date/amount', protect, requirePermission('BOOKING_CORRECT_AMOUNT'), complaintLink('AMOUNT_CORRECTION', cl.invoiceDayAmount), dailyAttendanceController.correctInvoiceAmountForDay);
router.patch('/:booking_id/attendance/:attendance_id/amount', protect, requirePermission('BOOKING_CORRECT_AMOUNT'), dailyAttendanceController.correctSalaryAmountForDay);
router.post('/:booking_id/corrections/bulk', protect, requirePermission('BOOKING_CORRECT_AMOUNT'), complaintLink('AMOUNT_CORRECTION', cl.bulkCorrection), dailyAttendanceController.correctAmountsBulk);

// Day-draft staging (Draft -> Preview -> Confirm): everything entered in the Day
// Detail modal is cached here until explicitly confirmed — see dailyDraftController.js.
router.get('/:booking_id/day-drafts', protect, requirePermission('VIEW_BOOKINGS'), dailyDraftController.listDayDrafts);
router.get('/:booking_id/day-draft', protect, requirePermission('VIEW_BOOKINGS'), dailyDraftController.getDayDraft);
router.put('/:booking_id/day-draft', protect, requirePermission('ATTENDANCE_RECORD'), dailyDraftController.upsertDayDraft);
router.delete('/:booking_id/day-draft', protect, requirePermission('ATTENDANCE_RECORD'), dailyDraftController.discardDayDraft);
router.post('/:booking_id/day-draft/confirm', protect, requirePermission('ATTENDANCE_CONFIRM_DAY'), dailyDraftController.confirmDayDraft);

// Shift patterns + per-shift staff assignment (SHIFT_BASED only)
router.get('/:booking_id/shift-pattern', protect, requirePermission('VIEW_BOOKINGS'), shiftPatternController.getShiftPattern);
router.get('/:booking_id/shift-pattern/history', protect, requirePermission('VIEW_BOOKINGS'), shiftPatternController.getShiftPatternHistory);
router.post('/:booking_id/shift-pattern', protect, requirePermission('BOOKING_MANAGE_SHIFT_PATTERN'), shiftPatternController.createOrChangeShiftPattern);
router.get('/:booking_id/shift-slots', protect, requirePermission('VIEW_BOOKINGS'), shiftPatternController.getShiftSlots);
router.post('/:booking_id/shift-slots/:shift_slot_id/assign-staff', protect, requirePermission('ASSIGNMENT_ASSIGN'), shiftPatternController.assignStaffToSlot);
router.post('/:booking_id/shift-slots/:shift_slot_id/reassign-staff', protect, requirePermission('ASSIGNMENT_UPDATE'), shiftPatternController.reassignSlotStaff);

// Manual daily client invoicing (SHIFT_BASED/VISITING always, LIVE_IN when invoicing_mode = MANUAL)
router.get('/:booking_id/daily-invoices', protect, requirePermission('VIEW_BOOKINGS'), bookingController.getBookingDailyInvoices);
router.post('/:booking_id/daily-invoices', protect, requirePermission('BOOKING_CONFIRM_DAILY_INVOICE'), bookingController.confirmDailyInvoice);
router.patch('/:booking_id/invoicing-mode', protect, requirePermission('BOOKING_UPDATE_INVOICING_MODE'), bookingController.updateInvoicingMode);
router.patch('/:booking_id/rates', protect, requirePermission('BOOKING_UPDATE_RATE'), coordinatorLock, complaintLink('RATE_CHANGE', cl.rates), bookingController.updateBookingRates);
// Move a SHIFT_BASED booking's start date earlier (super admin by default). Moves no money.
router.get('/:booking_id/start-date/preview', protect, requirePermission('BOOKING_CHANGE_START_DATE'), coordinatorLock, bookingController.previewStartDate);
router.patch('/:booking_id/start-date', protect, requirePermission('BOOKING_CHANGE_START_DATE'), coordinatorLock, bookingController.changeStartDate);
router.post('/:booking_id/handoff-move/preview', protect, requirePermission('BOOKING_MOVE_HANDOFF'), coordinatorLock, bookingController.previewHandoffMove);
router.post('/:booking_id/handoff-move', protect, requirePermission('BOOKING_MOVE_HANDOFF'), coordinatorLock, bookingController.moveHandoff);
router.post('/:booking_id/logout-correction/preview', protect, requirePermission('BOOKING_CORRECT_LOGOUT'), coordinatorLock, bookingController.previewLogoutCorrection);
router.post('/:booking_id/logout-correction', protect, requirePermission('BOOKING_CORRECT_LOGOUT'), coordinatorLock, bookingController.correctLogoutDate);
// Not-started bookings (PENDING, staff still scheduled): move the start date to today or later.
router.get('/:booking_id/scheduled-start/preview', protect, requirePermission('BOOKING_CHANGE_SCHEDULED_START'), coordinatorLock, bookingController.previewScheduledStart);
router.patch('/:booking_id/scheduled-start', protect, requirePermission('BOOKING_CHANGE_SCHEDULED_START'), coordinatorLock, complaintLink('START_DATE_CHANGE', cl.scheduledStart), bookingController.changeScheduledStart);

// Undecided days: read them, and pay / invoice / skip them (each part checks its own permission).
router.get('/:booking_id/undecided-days', protect, requirePermission('VIEW_BOOKINGS'), closedBookingController.getUndecidedDays);
router.post('/:booking_id/decide-days', protect, coordinatorLock, closedBookingController.decideDays);
// Days worked before the start or after the end of a closed booking.
router.get('/:booking_id/closed-days/options', protect, requirePermission('BOOKING_ADD_CLOSED_DAYS'), coordinatorLock, closedBookingController.getAddDaysOptions);
router.post('/:booking_id/closed-days/preview', protect, requirePermission('BOOKING_ADD_CLOSED_DAYS'), coordinatorLock, closedBookingController.previewAddDays);
router.post('/:booking_id/closed-days', protect, requirePermission('BOOKING_ADD_CLOSED_DAYS'), coordinatorLock, closedBookingController.addDays);
// Closed by mistake: comes back as Paused.
router.get('/:booking_id/reopen/preview', protect, requirePermission('BOOKING_REOPEN'), coordinatorLock, closedBookingController.previewReopen);
router.post('/:booking_id/reopen', protect, requirePermission('BOOKING_REOPEN'), coordinatorLock, closedBookingController.reopenBooking);
router.post('/:booking_id/attendance/undo-revoke', protect, requirePermission('ATTENDANCE_UNDO_REVOKE'), coordinatorLock, closedBookingController.undoRevoke);

// Hospitalization status (any service model — patient may be admitted mid-booking)
router.patch('/:booking_id/hospitalization', protect, requirePermission('BOOKING_UPDATE_HOSPITALIZATION'), bookingController.updateHospitalizationStatus);

// Per-shift schedule (derived, manual — no cron) + waive/reschedule for SHIFT_BASED bookings
router.get('/:booking_id/shift-schedule', protect, requirePermission('VIEW_BOOKINGS'), bookingController.getShiftSchedule);
router.get('/:booking_id/shift-reschedules', protect, requirePermission('VIEW_BOOKINGS'), bookingController.getShiftReschedules);
router.post('/:booking_id/shift-occurrences/waive', protect, requirePermission('BOOKING_WAIVE_SHIFT'), bookingController.waiveShiftOccurrence);
router.post('/:booking_id/shift-occurrences/reschedule', protect, requirePermission('BOOKING_RESCHEDULE_SHIFT'), bookingController.rescheduleShiftOccurrence);
router.post('/:booking_id/shift-occurrences/:reschedule_id/cancel', protect, requirePermission('BOOKING_CANCEL_RESCHEDULE'), bookingController.cancelShiftReschedule);

// Notes CRUD
router.post('/:booking_id/notes', protect, requirePermission('BOOKING_ADD_NOTE'), coordinatorLock, bookingNotesController.addNote);
router.get('/:booking_id/notes', protect, requirePermission('VIEW_BOOKINGS'), bookingNotesController.getBookingNotes);
router.patch('/:booking_id/notes/:note_id', protect, requirePermission('BOOKING_EDIT_NOTE'), coordinatorLock, bookingNotesController.updateNote);
router.delete('/:booking_id/notes/:note_id', protect, requirePermission('BOOKING_DELETE_NOTE'), coordinatorLock, bookingNotesController.deleteNote);

// Permanently deletes the booking and every related record. Not a delegable
// permission — SUPER_ADMIN only, on purpose, so it can never be granted via
// Custom Roles.
router.delete('/:booking_id/hard-delete', protect, restrictTo('SUPER_ADMIN'), bookingController.hardDeleteBooking);

module.exports = router;