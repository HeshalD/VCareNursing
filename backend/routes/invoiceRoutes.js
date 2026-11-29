const express = require('express');
const router = express.Router();
const { attachRegisterSession } = require('../middleware/registerSession');
const invoiceController = require('../controllers/invoiceController');
const { protect, restrictTo, requirePermission } = require('../middleware/authMiddleware');
const { complaintLink, describers: cl } = require('../middleware/complaintLink');
const { upload } = require('../config/cloudinaryConfig');

const ADMIN_ROLES = ['SUPER_ADMIN', 'COORDINATOR', 'ACCOUNTS'];

router.get('/', protect, requirePermission('VIEW_INVOICES'), invoiceController.listInvoices);
router.get('/:invoice_id', protect, requirePermission('VIEW_INVOICES'), invoiceController.getInvoice);
router.get('/:invoice_id/pdf', protect, requirePermission('VIEW_INVOICES'), invoiceController.getInvoicePdf);

// Restate a product/rental or extra-charge invoice's amount (marks it edited).
router.patch(
  '/:invoice_id/amount',
  protect,
  requirePermission('INVOICE_EDIT_AMOUNT'),
  complaintLink('AMOUNT_CORRECTION', cl.invoiceAmount),
  invoiceController.editInvoiceAmount
);

// Change the date an invoice is issued on (moves its ledger charge with it).
router.patch(
  '/:invoice_id/date',
  protect,
  requirePermission('INVOICE_EDIT_AMOUNT'),
  invoiceController.editInvoiceDate
);

// Cancel an unpaid per-line product invoice (removes it and its ledger charge, restores stock).
router.post(
  '/:invoice_id/cancel',
  protect,
  requirePermission('INVOICE_CANCEL'),
  complaintLink('INVOICE_CANCEL', cl.invoiceCancel),
  invoiceController.cancelProductInvoice
);

router.post(
  '/from-quote/:quote_id',
  protect,
  requirePermission('INVOICE_CREATE_FROM_QUOTE'),
  invoiceController.createInvoiceFromQuote
);

router.post(
  '/:invoice_id/resend',
  protect,
  requirePermission('INVOICE_RESEND'),
  invoiceController.resendInvoice
);

router.post(
  '/:invoice_id/record-payment',
  protect,
  requirePermission('INVOICE_RECORD_PAYMENT'),
  upload.single('payment_slip'),
  attachRegisterSession,
  invoiceController.recordInvoicePayment
);

module.exports = router;
