const http = require('http');
const express = require('express');
const cors = require('cors');
const compression = require('compression');
const authRoutes = require('./routes/authRoutes');
const clientRoutes = require('./routes/clientRoutes')
const productRoutes = require('./routes/productRoutes')
const staffRoutes = require('./routes/staffRoutes')
const serviceRequestRoutes = require('./routes/serviceRequestRoutes')
const quoteRoutes = require('./routes/quoteRoutes')
const bookingRoutes = require('./routes/bookingRoutes')
const patientRoutes = require('./routes/patientRoutes')
const statementRoutes = require('./routes/statementRoutes')
const paymentRoutes = require('./routes/paymentRoutes')
const paymentSlipRoutes = require('./routes/paymentSlipRoutes')
const migrateRoutes = require('./routes/migrateRoutes');
const staffWalletRoutes = require('./routes/staffWalletRoutes');
const staffLeaveRoutes = require('./routes/staffLeaveRoutes');
const staffReviewRoutes = require('./routes/staffReviewRoutes')
const financesRoutes = require('./routes/financesRoutes')
const bankAccountRoutes = require('./routes/bankAccountRoutes');
const vendorRoutes = require('./routes/vendorRoutes');
const staffAssignmentRoutes = require('./routes/staffAssignmentRoutes');
const staffChangeRequestRoutes = require('./routes/staffChangeRequestRoutes');
const locationRoutes = require('./routes/locationRoutes');
const activityLogRoutes = require('./routes/activityLogRoutes');
const statementTickRoutes = require('./routes/statementTickRoutes');
const ledgerHealthRoutes = require('./routes/ledgerHealthRoutes');
const billingApprovalRoutes = require('./routes/billingApprovalRoutes');
const clientPaymentRoutes = require('./routes/clientPaymentRoutes');
const receiptRoutes = require('./routes/receiptRoutes');
const clientPortalRoutes = require('./routes/clientPortalRoutes');
const transactionRoutes = require('./routes/transactionRoutes');
const cashRegisterRoutes = require('./routes/cashRegisterRoutes');
const permissionsRoutes = require('./routes/permissionsRoutes');
const customRolesRoutes = require('./routes/customRolesRoutes');
const internalStaffRoutes = require('./routes/internalStaffRoutes');
const internalStaffSalaryRoutes = require('./routes/internalStaffSalaryRoutes');
const deviceRoutes = require('./routes/deviceRoutes');
const notificationSettingsRoutes = require('./routes/notificationSettingsRoutes');
const documentRoutes = require('./routes/documentRoutes');
const priorityMembershipRoutes = require('./routes/priorityMembershipRoutes');
const successStoryRoutes = require('./routes/successStoryRoutes');
const scheduledActionsRoutes = require('./routes/scheduledActionsRoutes');
const salespersonRoutes = require('./routes/salespersonRoutes');
const recruiterRoutes = require('./routes/recruiterRoutes');
const bulkImportRoutes = require('./routes/bulkImportRoutes');
const dashboardRoutes = require('./routes/dashboardRoutes');
const staffDocUploadRoutes = require('./routes/staffDocUploadRoutes');
const clientReceiptUploadRoutes = require('./routes/clientReceiptUploadRoutes');
const walkInCustomerRoutes = require('./routes/walkInCustomerRoutes');
const invoiceRoutes = require('./routes/invoiceRoutes');
const rentalRoutes = require('./routes/rentalRoutes');
const complaintRoutes = require('./routes/complaintRoutes');
const startComplaintSla = require('./cron/complaintSla');
const whatsappWebhookRoutes = require('./routes/whatsappWebhookRoutes');
const whatsappInboxRoutes = require('./routes/whatsappInboxRoutes');
const { initWhatsappSocket } = require('./realtime/whatsappSocket');

const startDailyInvoicing = require('./cron/dailyInvoicing');
const startRentalInvoicing = require('./cron/rentalInvoicing');
const startRegFeeExpiry = require('./cron/regFeeExpiry');
const startRegFeeInvoiceDocs = require('./cron/regFeeInvoiceDocs');
const startCombinedInvoices = require('./cron/combinedInvoices');
const startStaffLeaveStatus = require('./cron/staffLeaveStatus');
const startLedgerHealth = require('./cron/ledgerHealth');

require('dotenv').config();

// Auto-run database migration in production (only if not already migrated)
if (process.env.NODE_ENV === 'production' && process.env.AUTO_MIGRATE !== 'false') {
  console.log('Running database migration...');
  const migrate = require('./migrate');
  migrate()
    .then(() => {
      console.log('Database migration completed successfully');
    })
    .catch((error) => {
      console.error('Database migration failed:', error);
      // Don't exit the process, let the server continue
    });
}

const app = express();

// Start the daily invoicing cron job
startDailyInvoicing();

// Start the monthly recurring rental invoicing cron job
startRentalInvoicing();

// Start the registration-fee (membership) 365-day expiry cron job
startRegFeeExpiry();
startRegFeeInvoiceDocs();
startCombinedInvoices();

// Start the staff leave status cron job (flips current_status ON_LEAVE/AVAILABLE
// as leaves start/expire on their own, without needing an admin action that day)
startStaffLeaveStatus();

// Start the nightly ledger health check (read-only audit of invoices, ledger and client totals)
startLedgerHealth();

// Hourly complaint check: overdue reminders + auto-close of resolved complaints (complaint rows only)
startComplaintSla();

// Middleware
// CORS setup – only permit origins configured via env or development host.
// CLIENT_URL may be a single origin or a comma-separated list
// (e.g. "https://vcarenursing.com,https://www.vcarenursing.com").
const envOrigins = (process.env.CLIENT_URL || '')
  .split(',')
  .map((o) => o.trim())
  .filter(Boolean);

const allowedOrigins = [
  ...envOrigins,
  'http://localhost:3000',
  'http://127.0.0.1:3000',
  'http://localhost:5173',
  'http://127.0.0.1:5173',
  'http://localhost:3001',
  'http://127.0.0.1:3001',
];

const corsOptions = {
  origin: (origin, callback) => {
    // allow requests with no origin (e.g., mobile apps, Postman)
    if (!origin) return callback(null, true);
    if (allowedOrigins.includes(origin)) {
      return callback(null, true);
    }
    callback(new Error(`Origin not allowed by CORS: ${origin}`));
  },
  credentials: true,
};

app.use(cors(corsOptions));
app.use(compression()); // gzip large JSON list responses
// Body parser. The WhatsApp webhook's HMAC signature is computed over the exact bytes Meta
// sent, so keep the raw buffer for that path only.
// 2mb (default is 100kb): bulk staff actions send every selected staff_profile_id, which
// passes 100kb at ~2,600 staff.
app.use(express.json({
  limit: '2mb',
  verify: (req, res, buf) => {
    if (req.originalUrl.startsWith('/api/whatsapp/webhook')) req.rawBody = buf;
  },
}));

// Request Logger
app.use((req, res, next) => {
  console.log(`${new Date().toISOString()} - ${req.method} ${req.url}`);
  next();
});

// Routes
app.use('/api/auth', authRoutes);
app.use('/api/client', clientRoutes);
app.use('/api/products', productRoutes);
app.use('/api/staff', staffRoutes);
app.use('/api/service-requests', serviceRequestRoutes);
app.use('/api/quotes', quoteRoutes);
app.use('/api/bookings', bookingRoutes);
app.use('/api/patients', patientRoutes);
app.use('/api/statement', statementRoutes);
app.use('/api/payment', paymentRoutes);
app.use('/api/payment-slips', paymentSlipRoutes);
app.use('/api/migrate', migrateRoutes); 
app.use('/api/staff-wallet', staffWalletRoutes);
app.use('/api/staff-leave', staffLeaveRoutes);
app.use('/api/staff-reviews', staffReviewRoutes);

app.use('/api/finances', financesRoutes);
app.use('/api/bank-accounts', bankAccountRoutes);
app.use('/api/vendors', vendorRoutes);
app.use('/api/assignments', staffAssignmentRoutes);
app.use('/api/staff-change-requests', staffChangeRequestRoutes);
app.use('/api/locations', locationRoutes);
app.use('/api/activity-log', activityLogRoutes);
app.use('/api/statement-ticks', statementTickRoutes);
app.use('/api/ledger-health', ledgerHealthRoutes);
app.use('/api/billing-approvals', billingApprovalRoutes);
app.use('/api/client-payments', clientPaymentRoutes);
app.use('/api/payment-receipts', receiptRoutes);
app.use('/api/client-portal', clientPortalRoutes);
app.use('/api/transactions', transactionRoutes);
app.use('/api/cash-register', cashRegisterRoutes);
app.use('/api/permissions', permissionsRoutes);
app.use('/api/custom-roles', customRolesRoutes);
app.use('/api/internal-staff', internalStaffRoutes);
app.use('/api/internal-staff-salary', internalStaffSalaryRoutes);
app.use('/api/devices', deviceRoutes);
app.use('/api/notification-settings', notificationSettingsRoutes);
app.use('/api/documents', documentRoutes);
app.use('/api/priority-membership', priorityMembershipRoutes);
app.use('/api/success-stories', successStoryRoutes);
app.use('/api/scheduled-actions', scheduledActionsRoutes);
app.use('/api/salespersons', salespersonRoutes);
app.use('/api/recruiters', recruiterRoutes);
app.use('/api/bulk-import', bulkImportRoutes);
app.use('/api/dashboard', dashboardRoutes);
app.use('/api/staff', staffDocUploadRoutes);
app.use('/api/client-receipt-upload', clientReceiptUploadRoutes);
app.use('/api/walk-in-customers', walkInCustomerRoutes);
app.use('/api/product-invoices', invoiceRoutes);
app.use('/api/rentals', rentalRoutes);
app.use('/api/complaints', complaintRoutes);
app.use('/api/admin-search', require('./routes/searchRoutes'));

// Health check endpoint for Render
app.get('/health', (req, res) => {
  res.status(200).json({ 
    status: 'ok', 
    timestamp: new Date().toISOString(),
    uptime: process.uptime()
  });
});

// Meta WhatsApp webhook (inbound messages + delivery receipts) — public, signature-checked.
app.use('/api/whatsapp/webhook', whatsappWebhookRoutes);
// Admin inbox (permission-gated; mounted after the webhook so that path is never auth-checked).
app.use('/api/whatsapp', whatsappInboxRoutes);

// Global Error Handler
app.use((err, req, res, next) => {
  console.error(err.stack);
  res.status(500).json({ status: 'error', message: err.message || 'Server Error' });
});

const PORT = process.env.PORT || 5000;
// An explicit http server so Socket.IO (live WhatsApp inbox) can share the port with Express.
const httpServer = http.createServer(app);
initWhatsappSocket(httpServer, (origin) => allowedOrigins.includes(origin));
httpServer.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
});