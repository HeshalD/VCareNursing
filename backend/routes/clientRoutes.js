const express = require('express');
const router = express.Router();
const { normalizeHonorificBody } = require('../utils/honorific');
const clientController = require('../controllers/clientController');
const bookingNotesController = require('../controllers/bookingNotesController');
const walletPaymentController = require('../controllers/walletPaymentController');
const { protect, restrictTo, requirePermission, requireOwnSalesRecord } = require('../middleware/authMiddleware');
const { uploadPaymentReceipt } = require('../middleware/uploadMiddleware');

// All routes below require login
router.use(protect);

// client profile endpoints
const registrationFeeVoidController = require('../controllers/registrationFeeVoidController');

router.get('/profile/user/:user_id', clientController.getClientProfileByUserId);
router.get('/active-bookings/:client_id', clientController.getActiveBookingByClientID);
router.get('/active-bookings', clientController.getActiveBookingByClientID);
router.get('/all-bookings/:client_id', clientController.getAllBookingsForClient);
router.get('/all-bookings', clientController.getAllBookingsForClient);
router.get('/service-history/:client_id', clientController.getClientServiceHistory);
// Admin: enriched booking history for dashboard
router.get('/:client_id/bookings', protect, requirePermission('VIEW_USER_MANAGEMENT'), clientController.getAdminClientBookings);
router.get('/:client_id/bookings-paginated', protect, requirePermission('VIEW_USER_MANAGEMENT'), clientController.getAdminClientBookingsPaginated);
router.get('/:client_id/notes', protect, requirePermission('VIEW_USER_MANAGEMENT'), requireOwnSalesRecord('client_id', 'client_salesperson_assignments'), bookingNotesController.getClientNotes);
router.post('/:client_id/notes', protect, requirePermission('CLIENT_ADD_NOTE'), requireOwnSalesRecord('client_id', 'client_salesperson_assignments'), bookingNotesController.addClientNote);
router.patch('/:client_id/notes/:note_id', protect, requirePermission('CLIENT_EDIT_NOTE'), bookingNotesController.updateClientNote);
router.delete('/:client_id/notes/:note_id', protect, requirePermission('CLIENT_DELETE_NOTE'), bookingNotesController.deleteClientNote);
// Admin consolidated client detail - keep before generic '/:client_id' route
router.get('/:client_id/detail', protect, requirePermission('VIEW_USER_MANAGEMENT'), clientController.getAdminClientDetail);
router.patch('/:client_id/deactivate', protect, requirePermission('CLIENT_DEACTIVATE'), clientController.deactivateClientProfile);
router.patch('/:client_id/reactivate', protect, requirePermission('CLIENT_DEACTIVATE'), clientController.reactivateClientProfile);
router.delete('/:client_id', protect, requirePermission('CLIENT_DELETE'), clientController.deleteClientProfile);
// SUPER_ADMIN-only override of the delete block (hard-deletes the client and everything attached)
router.get('/:client_id/delete-impact', protect, restrictTo('SUPER_ADMIN'), clientController.getClientDeleteImpact);
router.delete('/:client_id/force', protect, restrictTo('SUPER_ADMIN'), clientController.forceDeleteClientProfile);
// No coordinator lock on client edits: anyone with CLIENT_EDIT can update any client's details.
router.patch('/:client_id/billing', protect, requirePermission('CLIENT_EDIT'), normalizeHonorificBody, clientController.updateClientCompanyName);
router.patch('/:client_id/profile', protect, requirePermission('CLIENT_EDIT'), clientController.updateClientProfile);
router.post('/:client_id/send-reg-fee-invoice', protect, requirePermission('CLIENT_SEND_REG_FEE_INVOICE'), clientController.sendRegFeeInvoice);
router.patch('/:client_id/reg-fee-status', protect, requirePermission('CLIENT_EDIT'), clientController.updateRegFeeStatus);
router.patch('/:client_id/reg-fee-amount', protect, requirePermission('CLIENT_EDIT'), clientController.updateRegFeeAmount);
router.post('/:client_id/verify-reg-fee-payment', protect, requirePermission('CLIENT_RECORD_PAYMENT'), clientController.verifyRegFeePayment);
router.post('/:client_id/backdate-reg-fee-payment', protect, requirePermission('CLIENT_RECORD_PAST_REG_FEE'), clientController.backdateRegFeePayment);
router.post('/:client_id/admin-upload-reg-fee-receipt', protect, requirePermission('CLIENT_RECORD_PAYMENT'), uploadPaymentReceipt, clientController.adminUploadRegFeeReceipt);
router.get('/:client_id/invoices', protect, requirePermission('VIEW_USER_MANAGEMENT'), clientController.getClientInvoices);
// Pay unpaid invoices from the client's wallet (care days, products/rentals, registration fee)
router.get('/:client_id/wallet-pay/info', protect, requirePermission('INVOICE_PAY_FROM_WALLET'), walletPaymentController.getWalletPayInfo);
router.post('/:client_id/wallet-pay/preview', protect, requirePermission('INVOICE_PAY_FROM_WALLET'), walletPaymentController.previewWalletPay);
router.post('/:client_id/wallet-pay', protect, requirePermission('INVOICE_PAY_FROM_WALLET'), walletPaymentController.walletPay);
router.get('/:client_id/financial-breakdown/:metric', protect, requirePermission('VIEW_USER_MANAGEMENT'), clientController.getClientFinancialBreakdown);
// Void a registration fee (paid, waived, expired or unpaid)
router.get('/:client_id/voidable-reg-fees', protect, requirePermission('CLIENT_VOID_REG_FEE'), registrationFeeVoidController.getVoidableFees);
router.post('/:client_id/void-reg-fee/preview', protect, requirePermission('CLIENT_VOID_REG_FEE'), registrationFeeVoidController.previewVoid);
router.post('/:client_id/void-reg-fee', protect, requirePermission('CLIENT_VOID_REG_FEE'), registrationFeeVoidController.voidFee);
// Registration fee invoices — must stay above the generic '/:client_id' catch-all route below.
router.get('/reg-fee-integrity', protect, requirePermission('VIEW_USER_MANAGEMENT'), clientController.getRegFeeIntegrity);
router.get('/all-reg-fee-invoices', protect, requirePermission('VIEW_USER_MANAGEMENT'), clientController.getAllRegFeeInvoices);
router.get('/registration-fees-overview', protect, requirePermission('VIEW_USER_MANAGEMENT'), clientController.getRegistrationFeesOverview);
router.get('/:client_id/registration-audit', protect, requirePermission('VIEW_USER_MANAGEMENT'), clientController.getClientRegistrationAudit);
router.get('/:client_id/reg-fee-invoices', protect, requirePermission('VIEW_USER_MANAGEMENT'), clientController.getClientRegFeeInvoices);
router.patch('/reg-fee-invoices/:invoice_id/date', protect, requirePermission('INVOICE_EDIT_DATE'), clientController.editRegFeeInvoiceDate);
router.delete('/reg-fee-invoices/:invoice_id', protect, requirePermission('REG_FEE_INVOICE_DELETE'), clientController.deleteRegFeeInvoice);
router.post('/reg-fee-invoices/:invoice_id/resend', protect, requirePermission('INVOICE_RESEND'), clientController.resendRegFeeInvoice);
// Overdue invoices ledger — must stay above the generic '/:client_id' catch-all route below.
router.get('/all-overdue-invoices', protect, requirePermission('VIEW_USER_MANAGEMENT'), clientController.getAllOverdueInvoices);
router.get('/:client_id/overdue-invoices', protect, requirePermission('VIEW_USER_MANAGEMENT'), clientController.getClientOverdueInvoices);

// On-demand daily invoice PDF download / resend (must be before /:client_id catch-all)
router.get('/invoice-pdf/:daily_invoice_id', protect, requirePermission('VIEW_USER_MANAGEMENT'), clientController.downloadDailyInvoicePdf);
router.post('/invoice/:daily_invoice_id/resend', protect, requirePermission('INVOICE_RESEND'), clientController.resendDailyInvoice);

// Payment and financial endpoints
router.get('/payment-history/:client_id', clientController.getClientPaymentHistory);
router.get('/payment-history', clientController.getClientPaymentHistory);
router.get('/wallet-balance/:client_id', clientController.getClientWalletBalance);
router.get('/wallet-balance', clientController.getClientWalletBalance);
router.get('/overdue-payments/:client_id', clientController.getOverduePayments);
router.get('/overdue-payments', clientController.getOverduePayments);

// Admin proxy-create client (bypasses OTP)
router.post('/proxy-create', protect, requirePermission('CLIENT_PROXY_CREATE'), normalizeHonorificBody, clientController.proxyCreateClient);

// Global admin invoices list (must be before /:client_id catch-all)
router.get('/all-invoices', protect, requirePermission('VIEW_USER_MANAGEMENT'), clientController.getAdminInvoices);

// Generic client profile route - MUST come after specific routes
router.get('/:client_id', clientController.getClientProfile);
router.patch('/update-me', normalizeHonorificBody, clientController.updateMe);
router.delete('/delete-me', clientController.deleteMe);

// bookings endpoints
// No attachSalesScope here: VIEW_USER_MANAGEMENT grants the full client list,
// including to SALES-role accounts. Sales scoping only applies to bookings and
// to the per-client :client_id routes (notes, etc.) via requireOwnSalesRecord.
router.get('/', protect, requirePermission('VIEW_USER_MANAGEMENT'), clientController.getAllClients);

module.exports = router;