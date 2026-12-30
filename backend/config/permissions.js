// Permission registry — single source of truth for all admin permission keys.
// category 'page'   → controls sidebar visibility in the frontend.
// category 'action' → controls individual operations within a page.
// entity/verb (action-category only) → what the Staff Permissions / Custom Roles
// UI groups by: entity is the thing being acted on (e.g. "Booking Note"), verb is
// the specific action (e.g. "Add"). Purely UI metadata — auth only ever checks the
// key itself, see middleware/authMiddleware.js requirePermission().
// SUPER_ADMIN bypasses all checks and is never stored in staff_permissions.

const PERMISSIONS = {
  // ── Pages ─────────────────────────────────────────────────────────────────
  VIEW_DASHBOARD:              { label: 'View Dashboard Overview',          module: 'Dashboard',            category: 'page' },
  VIEW_BOOKINGS:               { label: 'View Bookings',                    module: 'Bookings',             category: 'page' },
  VIEW_SERVICE_REQUESTS:       { label: 'View Service Requests',            module: 'Service Requests',     category: 'page' },
  VIEW_TERMINATION_REQUESTS:   { label: 'View Termination Requests',        module: 'Terminations',         category: 'page' },
  VIEW_ADVANCE_REQUESTS:       { label: 'View Advance Requests',            module: 'Advance Requests',     category: 'page' },
  VIEW_WORKER_VERIFICATIONS:   { label: 'View Worker Verifications',        module: 'Worker Verifications', category: 'page' },
  VIEW_CHANGE_REQUESTS:        { label: 'View Change Requests',             module: 'Change Requests',      category: 'page' },
  VIEW_USER_MANAGEMENT:        { label: 'View User Management',             module: 'User Management',      category: 'page' },
  VIEW_PATIENTS:               { label: 'View Patients / Care Profiles',    module: 'Patients',             category: 'page' },
  VIEW_QUOTATIONS:             { label: 'View Quotations',                  module: 'Quotations',           category: 'page' },
  VIEW_TRANSACTIONS:           { label: 'View Transactions',                module: 'Transactions',         category: 'page' },
  VIEW_FINANCIAL:              { label: 'View Financial Overview',          module: 'Financial',            category: 'page' },
  VIEW_STATEMENTS:             { label: 'View Statements',                  module: 'Statements',           category: 'page' },
  VIEW_BANK_ACCOUNTS:          { label: 'View Bank Accounts',               module: 'Bank Accounts',        category: 'page' },
  VIEW_VENDORS:                { label: 'View Vendors',                     module: 'Vendors',              category: 'page' },
  VIEW_ACTIVITY_LOG:           { label: 'View Activity Log',                module: 'Activity Log',         category: 'page' },
  VIEW_LEDGER_HEALTH:          { label: 'View Ledger Health Check',         module: 'Ledger Health',        category: 'page' },
  VIEW_STAFF_REVIEWS:          { label: 'View Staff Reviews',               module: 'Staff Reviews',        category: 'page' },
  VIEW_SETTINGS:               { label: 'View Settings',                    module: 'Settings',             category: 'page' },
  VIEW_NOTIFICATIONS:          { label: 'View Notifications & Messages',    module: 'Notifications',        category: 'page' },
  VIEW_DOCUMENTS:              { label: 'View Documents',                   module: 'Documents',            category: 'page' },
  VIEW_WHATSAPP:               { label: 'View WhatsApp Inbox',              module: 'WhatsApp Inbox',       category: 'page' },
  VIEW_INVOICES:               { label: 'View Invoices',                    module: 'Invoices',             category: 'page' },
  VIEW_RECEIPTS:               { label: 'View Receipts',                    module: 'Receipts',             category: 'page' },
  VIEW_PRODUCTS:               { label: 'View Products',                    module: 'Products',             category: 'page' },
  VIEW_RENTALS:                { label: 'View Rentals',                     module: 'Rentals',              category: 'page' },
  VIEW_RECRUITERS:             { label: 'View Recruiters',                  module: 'Recruiters',           category: 'page' },
  VIEW_SALESPERSONS:           { label: 'View Salespersons',                module: 'Salespersons',         category: 'page' },
  VIEW_STAFF_LEAVES:           { label: 'View Staff Leaves',                module: 'Staff Leaves',         category: 'page' },
  VIEW_COMPLAINTS:             { label: 'View Complaints',                  module: 'Complaints',           category: 'page' },

  // ── Complaints ────────────────────────────────────────────────────────────
  // Corrective actions taken from a complaint (swap, revoke, correct amount, ...) keep
  // their own permissions — these only gate the complaint workflow itself.
  COMPLAINT_CREATE_ON_BEHALF:  { label: 'Log Complaint for a Client',       module: 'Complaints', entity: 'Complaint', verb: 'Log for Client', category: 'action' },
  COMPLAINT_ASSIGN:            { label: 'Assign Complaint Owner',           module: 'Complaints', entity: 'Complaint', verb: 'Assign',         category: 'action' },
  COMPLAINT_RESOLVE:           { label: 'Reply to / Resolve / Reject Complaint', module: 'Complaints', entity: 'Complaint', verb: 'Handle',   category: 'action' },
  COMPLAINT_ESCALATE:          { label: 'Escalate Complaint',               module: 'Complaints', entity: 'Complaint', verb: 'Escalate',       category: 'action' },
  COMPLAINT_GOODWILL_CREDIT:   { label: 'Give Goodwill Wallet Credit',      module: 'Complaints', entity: 'Complaint', verb: 'Goodwill Credit', category: 'action' },
  STAFF_ISSUE_WARNING:         { label: 'Issue Staff Warning',              module: 'Complaints', entity: 'Disciplinary Record', verb: 'Issue', category: 'action' },
  VIEW_BULK_IMPORT:            { label: 'View Bulk Import',                 module: 'Bulk Import',          category: 'page' },
  VIEW_UPCOMING_EVENTS:        { label: 'View Upcoming Events',             module: 'Upcoming Events',      category: 'page' },
  VIEW_SUCCESS_STORIES:        { label: 'View Success Stories',             module: 'Success Stories',      category: 'page' },
  VIEW_CASH_REGISTER:          { label: 'View Cash Register',               module: 'Cash Register',        category: 'page' },

  // ── Bookings ──────────────────────────────────────────────────────────────
  BOOKING_RECORD_PAYMENT:      { label: 'Record Booking Payment',           module: 'Bookings', entity: 'Booking Payment',   verb: 'Record',                    category: 'action' },
  BOOKING_VERIFY_PAYMENT:      { label: 'Verify Booking Payment',           module: 'Bookings', entity: 'Booking Payment',   verb: 'Verify',                    category: 'action' },
  BOOKING_REJECT_PAYMENT:      { label: 'Reject Booking Payment',           module: 'Bookings', entity: 'Booking Payment',   verb: 'Reject',                    category: 'action' },
  BOOKING_WALLET_PAYOFF:       { label: 'Record Wallet Payoff',             module: 'Bookings', entity: 'Booking Payment',   verb: 'Record Wallet Payoff',      category: 'action' },
  BOOKING_SWAP_STAFF:          { label: 'Swap Assigned Staff',              module: 'Bookings', entity: 'Staff Assignment',  verb: 'Swap',                      category: 'action' },
  // BOOKING_APPROVE_TERMINATION is unused — the real termination-approval endpoint is
  // gated by TERMINATION_APPROVE (Terminations module) instead. Kept mapped for now
  // (flagged 2026-08 for a future cleanup pass) rather than removed mid-redesign.
  BOOKING_APPROVE_TERMINATION: { label: 'Approve Termination Request',      module: 'Bookings', entity: 'Booking',           verb: 'Approve Termination',       category: 'action' },
  BOOKING_ADD_NOTE:            { label: 'Add Booking Note',                 module: 'Bookings', entity: 'Booking Note',      verb: 'Add',                       category: 'action' },
  BOOKING_EDIT_NOTE:           { label: 'Edit Booking Note',                module: 'Bookings', entity: 'Booking Note',      verb: 'Edit',                      category: 'action' },
  BOOKING_DELETE_NOTE:         { label: 'Delete Booking Note',              module: 'Bookings', entity: 'Booking Note',      verb: 'Delete',                    category: 'action' },
  BOOKING_SEND_STATEMENT:      { label: 'Send Booking Statement',           module: 'Bookings', entity: 'Booking',           verb: 'Send Statement',            category: 'action' },
  BOOKING_SEND_STAFF_PROFILE:  { label: 'Send Staff Profile to Client',     module: 'Bookings', entity: 'Staff Assignment',  verb: 'Send Staff Profile',        category: 'action' },
  BOOKING_EXTEND:              { label: 'Extend Booking',                   module: 'Bookings', entity: 'Booking',           verb: 'Extend',                    category: 'action' },
  BOOKING_COMPLETE:            { label: 'Complete Booking',                 module: 'Bookings', entity: 'Booking',           verb: 'Complete',                  category: 'action' },
  BOOKING_TERMINATE:           { label: 'Admin-Terminate Booking',          module: 'Bookings', entity: 'Booking',           verb: 'Terminate',                 category: 'action' },
  BOOKING_CREATE_DIRECT:       { label: 'Create Direct Booking',            module: 'Bookings', entity: 'Booking',           verb: 'Create Direct',             category: 'action' },
  BOOKING_CONVERT_FROM_LEAD:   { label: 'Convert Lead to Booking',          module: 'Bookings', entity: 'Booking',           verb: 'Convert from Lead',         category: 'action' },
  BOOKING_PAUSE:               { label: 'Pause Booking',                    module: 'Bookings', entity: 'Booking',           verb: 'Pause',                     category: 'action' },
  BOOKING_RESUME:              { label: 'Resume Booking',                   module: 'Bookings', entity: 'Booking',           verb: 'Resume',                    category: 'action' },
  BOOKING_FORCE_STOP:          { label: 'Force-Stop Booking',               module: 'Bookings', entity: 'Booking',           verb: 'Force-Stop',                category: 'action' },
  BOOKING_MANAGE_SHIFT_PATTERN: { label: 'Create/Change Shift Pattern',     module: 'Bookings', entity: 'Shift Pattern',     verb: 'Create/Change',             category: 'action' },
  BOOKING_UPDATE_HOSPITALIZATION: { label: 'Update Hospitalization Status', module: 'Bookings', entity: 'Booking',           verb: 'Update Hospitalization',    category: 'action' },
  BOOKING_UPDATE_RATE:         { label: 'Update Client Billing Rate',       module: 'Bookings', entity: 'Booking',           verb: 'Update Rate',               category: 'action' },

  // ── Staff Assignment ──────────────────────────────────────────────────────
  ASSIGNMENT_ASSIGN:           { label: 'Assign Staff to Booking',          module: 'Bookings', entity: 'Staff Assignment',  verb: 'Assign',                    category: 'action' },
  ASSIGNMENT_UPDATE:           { label: 'Update Staff Assignment',          module: 'Bookings', entity: 'Staff Assignment',  verb: 'Update',                    category: 'action' },
  ASSIGNMENT_COMPLETE:         { label: 'Complete Staff Assignment',        module: 'Bookings', entity: 'Staff Assignment',  verb: 'Complete',                  category: 'action' },

  // ── Service Requests ──────────────────────────────────────────────────────
  SERVICE_REQUEST_CREATE:      { label: 'Create Service Request',           module: 'Service Requests', entity: 'Service Request', verb: 'Create',              category: 'action' },
  SERVICE_REQUEST_EDIT:        { label: 'Edit Service Request',             module: 'Service Requests', entity: 'Service Request', verb: 'Edit',                category: 'action' },
  SERVICE_REQUEST_CONVERT:     { label: 'Convert Request to Booking',       module: 'Service Requests', entity: 'Service Request', verb: 'Convert to Booking',  category: 'action' },
  SERVICE_REQUEST_SEND_CANDIDATE: { label: 'Send Candidate Profile',        module: 'Service Requests', entity: 'Service Request', verb: 'Send Candidate Profile', category: 'action' },
  // Key name kept (stored in staff_permissions rows); the coordinator on a request is now called the salesperson.
  SERVICE_REQUEST_ASSIGN_COORDINATOR: { label: 'Select Salesperson on Request', module: 'Service Requests', entity: 'Service Request', verb: 'Select Salesperson', category: 'action' },
  // Once a salesperson is selected on a request it is locked; only holders of this (super admin by default) can change it.
  SERVICE_REQUEST_REASSIGN_SALESPERSON: { label: 'Reassign Request Salesperson', module: 'Service Requests', entity: 'Service Request', verb: 'Reassign Salesperson', category: 'action' },
  SERVICE_REQUEST_NOTIFICATIONS: { label: 'Manage New-Request Email Recipients', module: 'Service Requests', entity: 'Service Request', verb: 'Manage Notification Emails', category: 'action' },

  // ── Quotations ────────────────────────────────────────────────────────────
  QUOTATION_CREATE:            { label: 'Create Quotation',                 module: 'Quotations', entity: 'Quotation',        verb: 'Create',                   category: 'action' },
  QUOTATION_EDIT:              { label: 'Edit Quotation',                   module: 'Quotations', entity: 'Quotation',        verb: 'Edit',                     category: 'action' },
  // Add / remove / change a quotation's line items. Only possible while no payment has been recorded against it.
  QUOTATION_EDIT_LINE_ITEMS:   { label: 'Edit Quotation Line Items (before payment)', module: 'Quotations', entity: 'Quotation', verb: 'Edit Line Items', category: 'action' },
  QUOTATION_SEND:              { label: 'Send Quote to Client',             module: 'Quotations', entity: 'Quotation',        verb: 'Send',                     category: 'action' },
  QUOTATION_RECORD_PAYMENT:    { label: 'Record Quote Payment',             module: 'Quotations', entity: 'Quotation Payment', verb: 'Record',                 category: 'action' },
  QUOTATION_VERIFY_PAYMENT:    { label: 'Verify Quote Payment',             module: 'Quotations', entity: 'Quotation Payment', verb: 'Verify',                 category: 'action' },
  QUOTATION_REJECT_PAYMENT:    { label: 'Reject Quote Payment',             module: 'Quotations', entity: 'Quotation Payment', verb: 'Reject',                 category: 'action' },
  PRESET_CREATE:               { label: 'Create Preset Item',               module: 'Quotations', entity: 'Preset Item',      verb: 'Create',                   category: 'action' },
  PRESET_EDIT:                 { label: 'Edit Preset Item',                 module: 'Quotations', entity: 'Preset Item',      verb: 'Edit',                     category: 'action' },
  PRESET_DELETE:                { label: 'Delete Preset Item',              module: 'Quotations', entity: 'Preset Item',      verb: 'Delete',                   category: 'action' },
  QUOTATION_ACCEPT:            { label: 'Accept Quote on Client\'s Behalf', module: 'Quotations', entity: 'Quotation',        verb: 'Accept (on Client\'s Behalf)', category: 'action' },

  // Quotations for ongoing bookings: apply wallet money that is reserved for the client's OTHER bookings.
  QUOTATION_USE_RESERVED_WALLET: { label: 'Use Reserved Wallet Money on a Quotation', module: 'Quotations', entity: 'Quotation', verb: 'Use Reserved Wallet Money', category: 'action' },

  // ── Advance Requests ──────────────────────────────────────────────────────
  ADVANCE_APPROVE:             { label: 'Approve Advance Request',          module: 'Advance Requests', entity: 'Advance Request', verb: 'Approve',            category: 'action' },
  ADVANCE_REJECT:              { label: 'Reject Advance Request',           module: 'Advance Requests', entity: 'Advance Request', verb: 'Reject',             category: 'action' },
  ADVANCE_UPDATE_THRESHOLD:    { label: 'Update Staff Advance Threshold',   module: 'Advance Requests', entity: 'Advance Settings', verb: 'Update Threshold',  category: 'action' },
  // Gives a staff member an advance that ignores the threshold and earnings limits (balance goes negative).
  // Requires the actor's password. Super admin only until granted to other internal staff.
  ADVANCE_OVER_GIVE:           { label: 'Give Over Advance (Beyond Earnings)', module: 'Advance Requests', entity: 'Advance', verb: 'Give Over Advance', category: 'action' },
  // Edit the amount / date of an approved advance, or delete it (reverses the wallet, earnings and ledger
  // entries). Used from the Advance Requests page and the staff details page. Super admin only until granted.
  ADVANCE_CORRECT:             { label: 'Edit / Delete Staff Advance',      module: 'Advance Requests', entity: 'Advance', verb: 'Edit / Delete',       category: 'action' },

  // ── Client Management ─────────────────────────────────────────────────────
  CLIENT_EDIT:                 { label: 'Edit Client Profile',              module: 'User Management', entity: 'Client Account', verb: 'Edit Profile',        category: 'action' },
  // UI-only gate for the "Add Client" button on the Client Management page. Not
  // enforced by any backend route, so other flows that create clients are unaffected.
  CLIENT_CREATE:               { label: 'Add Client (Client Management button)', module: 'User Management', entity: 'Client Account', verb: 'Add Client',       category: 'action' },
  CLIENT_DEACTIVATE:           { label: 'Deactivate / Activate Client',     module: 'User Management', entity: 'Client Account', verb: 'Deactivate/Activate',  category: 'action' },
  CLIENT_DELETE:               { label: 'Delete Client Profile',            module: 'User Management', entity: 'Client Account', verb: 'Delete',              category: 'action' },
  CLIENT_RECORD_PAYMENT:       { label: 'Record Client Payment',            module: 'User Management', entity: 'Client Billing', verb: 'Record Payment',      category: 'action' },
  CLIENT_SEND_STATEMENT:       { label: 'Send Client Statement',            module: 'User Management', entity: 'Client Billing', verb: 'Send Statement',      category: 'action' },
  CLIENT_ADD_NOTE:             { label: 'Add Client Note',                  module: 'User Management', entity: 'Client Note',    verb: 'Add',                 category: 'action' },
  CLIENT_EDIT_NOTE:            { label: 'Edit Client Note',                 module: 'User Management', entity: 'Client Note',    verb: 'Edit',                category: 'action' },
  CLIENT_DELETE_NOTE:          { label: 'Delete Client Note',               module: 'User Management', entity: 'Client Note',    verb: 'Delete',              category: 'action' },
  CLIENT_SEND_REG_FEE_INVOICE: { label: 'Send Registration Fee Invoice',    module: 'User Management', entity: 'Client Billing', verb: 'Send Reg. Fee Invoice', category: 'action' },
  CLIENT_WAIVE_REG_FEE:        { label: 'Waive Registration Fee',           module: 'User Management', entity: 'Client Billing', verb: 'Waive Reg. Fee',      category: 'action' },
  // Deletes an UNPAID registration fee invoice together with the unpaid fee charge it raised (the
  // charge must go too, or the invoice-document cron recreates the invoice). Paid invoices are blocked.
  CLIENT_VOID_REG_FEE:         { label: 'Void Registration Fee',            module: 'User Management', entity: 'Client Billing', verb: 'Void Reg. Fee',       category: 'action' },
  REG_FEE_INVOICE_DELETE:      { label: 'Delete Registration Fee Invoice',  module: 'User Management', entity: 'Client Billing', verb: 'Delete Reg. Fee Invoice', category: 'action' },
  REG_FEE_OVERRIDE:            { label: 'Override Registration Fee Check',  module: 'User Management', entity: 'Client Billing', verb: 'Override Reg. Fee Check', category: 'action' },
  CLIENT_RECORD_PAST_REG_FEE:  { label: 'Record Past Registration Fee',       module: 'User Management', entity: 'Client Billing', verb: 'Record Past Reg. Fee', category: 'action' },
  CLIENT_PROXY_CREATE:         { label: 'Proxy-Create Client Account',     module: 'User Management', entity: 'Client Account', verb: 'Create (Proxy)',      category: 'action' },
  WALKIN_CUSTOMER_CREATE:      { label: 'Create Walk-In Customer',          module: 'User Management', entity: 'Client Account', verb: 'Create (Walk-in)',    category: 'action' },

  // ── Staff (Nursing) Management ────────────────────────────────────────────
  STAFF_EDIT:                  { label: 'Edit Staff Profile',               module: 'User Management', entity: 'Staff (Nursing) Account', verb: 'Edit Profile', category: 'action' },
  STAFF_DEACTIVATE:            { label: 'Deactivate Staff Account',         module: 'User Management', entity: 'Staff (Nursing) Account', verb: 'Deactivate',   category: 'action' },
  STAFF_REACTIVATE:            { label: 'Reactivate Staff Account',         module: 'User Management', entity: 'Staff (Nursing) Account', verb: 'Reactivate',   category: 'action' },
  STAFF_PORTAL_ACCESS:         { label: 'Enable/Disable Staff Dashboard Access', module: 'User Management', entity: 'Staff (Nursing) Account', verb: 'Portal Access', category: 'action' },
  STAFF_CREATE_PAYOUT:         { label: 'Create Staff Payout',             module: 'User Management', entity: 'Staff Payout',            verb: 'Create Payout', category: 'action' },
  // Voiding a recorded payout puts the money back into the staff member's earnings and
  // removes it from the company account's ledger. Password-confirmed. Super admin only
  // until granted on the Permissions page (deliberately in no role template).
  STAFF_PAYOUT_VOID:           { label: 'Void Recorded Staff Payout (returns amount to earnings)', module: 'User Management', entity: 'Staff Payout', verb: 'Void Payout', category: 'action' },
  // Editing a recorded payout (amount, date, method, accounts, reference, notes) moves
  // the difference between the staff member's earnings and the company account.
  // Password-confirmed. Super admin by default; grant on the Permissions page.
  STAFF_PAYOUT_EDIT:           { label: 'Edit Recorded Staff Payout (amount, date, method, accounts)', module: 'User Management', entity: 'Staff Payout', verb: 'Edit Payout', category: 'action' },
  STAFF_ENTRY_EDIT:            { label: 'Edit / Void Staff Bonus or Deduction', module: 'User Management', entity: 'Staff Payout', verb: 'Edit / Void Entry', category: 'action' },
  STAFF_APPLY_DEDUCTION:       { label: 'Apply Staff Deduction',           module: 'User Management', entity: 'Staff Payout',            verb: 'Apply Deduction', category: 'action' },
  STAFF_APPLY_BONUS:           { label: 'Apply Staff Bonus',                module: 'User Management', entity: 'Staff Payout',            verb: 'Apply Bonus',   category: 'action' },
  STAFF_ADD_BANK_ACCOUNT:      { label: 'Add Staff Bank Account',           module: 'User Management', entity: 'Staff Bank Account',      verb: 'Add',          category: 'action' },
  STAFF_EDIT_BANK_ACCOUNT:     { label: 'Edit Staff Bank Account',          module: 'User Management', entity: 'Staff Bank Account',      verb: 'Edit',         category: 'action' },
  STAFF_DELETE_BANK_ACCOUNT:   { label: 'Delete Staff Bank Account',        module: 'User Management', entity: 'Staff Bank Account',      verb: 'Delete',       category: 'action' },
  STAFF_EXPORT_SALARY:         { label: 'Export Salary Sheet',              module: 'User Management', entity: 'Salary Sheet',            verb: 'Export',       category: 'action' },
  STAFF_NOTIFY_SALARY:         { label: 'Send Salary Sheet Notification',   module: 'User Management', entity: 'Salary Sheet',            verb: 'Notify',       category: 'action' },
  STAFF_PROXY_CREATE:          { label: 'Proxy-Create Staff Account',       module: 'User Management', entity: 'Staff (Nursing) Account', verb: 'Create (Proxy)', category: 'action' },
  STAFF_ADD_NOTE:              { label: 'Add Staff Note',                   module: 'User Management', entity: 'Staff Note',              verb: 'Add',          category: 'action' },
  STAFF_EDIT_NOTE:             { label: 'Edit Staff Note',                  module: 'User Management', entity: 'Staff Note',              verb: 'Edit',         category: 'action' },
  STAFF_DELETE_NOTE:           { label: 'Delete Staff Note',                module: 'User Management', entity: 'Staff Note',              verb: 'Delete',       category: 'action' },

  // ── Worker Verifications ──────────────────────────────────────────────────
  APPLICATION_ACCEPT:          { label: 'Accept Staff Application',         module: 'Worker Verifications', entity: 'Application',      verb: 'Accept',            category: 'action' },
  APPLICATION_REJECT:          { label: 'Reject Staff Application',         module: 'Worker Verifications', entity: 'Application',      verb: 'Reject',            category: 'action' },
  APPLICATION_UPDATE:          { label: 'Update Application Details',       module: 'Worker Verifications', entity: 'Application',      verb: 'Update',            category: 'action' },
  APPLICATION_SEND_AGREEMENT:  { label: 'Send Application Agreement',       module: 'Worker Verifications', entity: 'Application',      verb: 'Send Agreement',    category: 'action' },
  STAFF_DOC_SEND_REQUEST:      { label: 'Send Document Request',            module: 'Worker Verifications', entity: 'Staff Document',   verb: 'Send Request',      category: 'action' },
  STAFF_DOC_ADMIN_UPLOAD:      { label: 'Admin-Upload Staff Documents',     module: 'Worker Verifications', entity: 'Staff Document',   verb: 'Admin Upload',      category: 'action' },
  // Verify or reject a Grama Niladhari / Police report. Verifying locks it for the staff side.
  STAFF_DOC_VERIFY:            { label: 'Verify / Reject Staff Documents',  module: 'Worker Verifications', entity: 'Staff Document',   verb: 'Verify / Reject',   category: 'action' },

  // ── Change Requests ───────────────────────────────────────────────────────
  CHANGE_REQUEST_CLAIM:        { label: 'Claim Change Request',             module: 'Change Requests', entity: 'Change Request', verb: 'Claim',   category: 'action' },
  CHANGE_REQUEST_APPROVE:      { label: 'Approve Change Request',           module: 'Change Requests', entity: 'Change Request', verb: 'Approve', category: 'action' },
  CHANGE_REQUEST_REJECT:       { label: 'Reject Change Request',            module: 'Change Requests', entity: 'Change Request', verb: 'Reject',  category: 'action' },

  // ── Terminations ──────────────────────────────────────────────────────────
  TERMINATION_APPROVE:         { label: 'Approve Termination Request',      module: 'Terminations', entity: 'Termination Request', verb: 'Approve', category: 'action' },
  TERMINATION_REJECT:          { label: 'Reject Termination Request',       module: 'Terminations', entity: 'Termination Request', verb: 'Reject',  category: 'action' },

  // ── Transactions ──────────────────────────────────────────────────────────
  TRANSACTION_ADD_MANUAL:      { label: 'Add Manual Transaction',           module: 'Transactions', entity: 'Transaction', verb: 'Add Manual', category: 'action' },

  // ── Cash Register (frontdesk till) ────────────────────────────────────────
  // OPERATE covers the whole desk routine: open/close the day, take payments, pay money
  // out of the till, and edit/void the caller's OWN entries while the day is open.
  CASH_REGISTER_OPERATE:       { label: 'Operate Cash Register (open/close day, take payments, cash out)', module: 'Cash Register', entity: 'Cash Register', verb: 'Operate',        category: 'action' },
  CASH_REGISTER_VIEW_ALL:      { label: 'View All Register Days & Every Cashier Entry',               module: 'Cash Register', entity: 'Cash Register', verb: 'View All',       category: 'action' },
  CASH_REGISTER_MANAGE_ENTRIES: { label: 'Edit/Void Any Cashier Entry (open day)',                      module: 'Cash Register', entity: 'Cash Register', verb: 'Manage Entries', category: 'action' },
  CASH_REGISTER_REVIEW:        { label: 'Review Flagged Cash Variances',     module: 'Cash Register', entity: 'Cash Register', verb: 'Review Variance', category: 'action' },
  CASH_REGISTER_REOPEN:        { label: 'Reopen a Closed Register Day',      module: 'Cash Register', entity: 'Cash Register', verb: 'Reopen Day',      category: 'action' },

  // ── Patients / Care Profiles ──────────────────────────────────────────────
  PATIENT_CREATE:              { label: 'Create Care Profile',              module: 'Patients', entity: 'Care Profile', verb: 'Create', category: 'action' },
  PATIENT_EDIT:                { label: 'Edit Care Profile',                module: 'Patients', entity: 'Care Profile', verb: 'Edit',   category: 'action' },
  PATIENT_DELETE:              { label: 'Delete Care Profile',              module: 'Patients', entity: 'Care Profile', verb: 'Delete', category: 'action' },

  // ── Statements ────────────────────────────────────────────────────────────
  STATEMENT_SEND:              { label: 'Send Statement via WhatsApp',      module: 'Statements', entity: 'Statement', verb: 'Send',   category: 'action' },
  STATEMENT_DELETE:            { label: 'Delete Statement',                 module: 'Statements', entity: 'Statement', verb: 'Delete', category: 'action' },

  // ── Invoices ──────────────────────────────────────────────────────────────
  INVOICE_CREATE_FROM_QUOTE:   { label: 'Create Invoice from Quote',        module: 'Invoices', entity: 'Invoice', verb: 'Create from Quote', category: 'action' },
  INVOICE_RESEND:              { label: 'Resend Invoice',                   module: 'Invoices', entity: 'Invoice', verb: 'Resend',             category: 'action' },
  // Pay unpaid care-day, product/rental and registration-fee invoices out of the client's wallet
  // (client page → Invoices). Spending money reserved for OTHER bookings needs a reason and is logged.
  INVOICE_PAY_FROM_WALLET:     { label: 'Pay Invoices from Wallet',         module: 'Invoices', entity: 'Invoice', verb: 'Pay from Wallet',    category: 'action' },
  INVOICE_RECORD_PAYMENT:      { label: 'Record Invoice Payment',          module: 'Invoices', entity: 'Invoice', verb: 'Record Payment',     category: 'action' },
  // Restating the amount on a product/rental, extra-charge or combined quotation
  // invoice. Care-day invoices use BOOKING_CORRECT_AMOUNT; registration fees CLIENT_EDIT.
  INVOICE_EDIT_AMOUNT:         { label: 'Edit Invoice Amount',              module: 'Invoices', entity: 'Invoice', verb: 'Edit Amount',        category: 'action' },
  // Change the issue date of a product/rental invoice or a registration fee invoice (the ledger charge moves with it).
  INVOICE_EDIT_DATE:           { label: 'Edit Invoice Date',                module: 'Invoices', entity: 'Invoice', verb: 'Edit Date',          category: 'action' },
  // Cancelling an UNPAID product invoice (removes it and its ledger charge, puts stock back). Paid ones must be refunded first.
  INVOICE_CANCEL:              { label: 'Cancel Unpaid Product Invoice',    module: 'Invoices', entity: 'Invoice', verb: 'Cancel',             category: 'action' },

  // ── Receipts ──────────────────────────────────────────────────────────────
  RECEIPT_SEND:                { label: 'Send Receipt via WhatsApp',        module: 'Receipts', entity: 'Receipt', verb: 'Send', category: 'action' },
  RECEIPT_EDIT_PAYMENT:        { label: 'Edit Recorded Client Payment (voids & reissues receipt)', module: 'Receipts', entity: 'Receipt', verb: 'Edit Payment', category: 'action' },
  RECEIPT_DELETE_PAYMENT:      { label: 'Delete Recorded Client Payment (reverses ledger, wallet & invoices; deletes receipts)', module: 'Receipts', entity: 'Receipt', verb: 'Delete Payment', category: 'action' },

  // ── Bank Accounts (Company) ───────────────────────────────────────────────
  BANK_ACCOUNT_CREATE:         { label: 'Create Bank Account',              module: 'Bank Accounts', entity: 'Company Bank Account', verb: 'Create',                   category: 'action' },
  BANK_ACCOUNT_EDIT:           { label: 'Edit Bank Account',                module: 'Bank Accounts', entity: 'Company Bank Account', verb: 'Edit',                     category: 'action' },
  BANK_ACCOUNT_DEACTIVATE:     { label: 'Deactivate Bank Account',          module: 'Bank Accounts', entity: 'Company Bank Account', verb: 'Deactivate',               category: 'action' },
  BANK_ACCOUNT_TRANSFER:       { label: 'Transfer Between Bank Accounts',   module: 'Bank Accounts', entity: 'Company Bank Account', verb: 'Transfer Between Accounts', category: 'action' },
  BANK_TRANSACTION_VERIFY:     { label: 'Verify Bank Transaction',          module: 'Bank Accounts', entity: 'Bank Transaction',     verb: 'Verify',                   category: 'action' },
  PETTY_CASH_RECORD_TRANSACTION: { label: 'Record Petty Cash Transaction',  module: 'Bank Accounts', entity: 'Petty Cash',           verb: 'Record Transaction',       category: 'action' },

  // ── Vendors ───────────────────────────────────────────────────────────────
  VENDOR_CREATE:               { label: 'Create Vendor',                    module: 'Vendors', entity: 'Vendor', verb: 'Create',      category: 'action' },
  VENDOR_EDIT:                 { label: 'Edit Vendor',                      module: 'Vendors', entity: 'Vendor', verb: 'Edit',        category: 'action' },
  VENDOR_RECORD_BILL:          { label: 'Record Vendor Bill',               module: 'Vendors', entity: 'Vendor', verb: 'Record Bill', category: 'action' },
  VENDOR_PAY_BILL:             { label: 'Pay Vendor Bill',                  module: 'Vendors', entity: 'Vendor', verb: 'Pay Bill',    category: 'action' },

  // ── Staff Reviews ─────────────────────────────────────────────────────────
  REVIEW_TOGGLE_VISIBILITY:    { label: 'Toggle Review Visibility',         module: 'Staff Reviews', entity: 'Staff Review', verb: 'Toggle Visibility', category: 'action' },
  REVIEW_SEND_REQUEST:         { label: 'Send Review Request to Client',    module: 'Staff Reviews', entity: 'Staff Review', verb: 'Send Request',      category: 'action' },
  REVIEW_ADMIN_CREATE:         { label: 'Admin-Create Staff Review',        module: 'Staff Reviews', entity: 'Staff Review', verb: 'Admin-Create',      category: 'action' },
  REVIEW_APPROVE:              { label: 'Approve / Reject Client Reviews',  module: 'Staff Reviews', entity: 'Staff Review', verb: 'Approve / Reject',  category: 'action' },
  REVIEW_EDIT:                 { label: 'Edit a Staff Review',              module: 'Staff Reviews', entity: 'Staff Review', verb: 'Edit',              category: 'action' },
  REVIEW_DELETE:               { label: 'Delete a Staff Review',            module: 'Staff Reviews', entity: 'Staff Review', verb: 'Delete',            category: 'action' },

  // ── Success Stories ───────────────────────────────────────────────────────
  STORY_CREATE_EDIT:           { label: 'Create / Edit Success Story',      module: 'Success Stories', entity: 'Success Story', verb: 'Create / Edit', category: 'action' },
  STORY_PUBLISH:               { label: 'Publish / Unpublish Success Story', module: 'Success Stories', entity: 'Success Story', verb: 'Publish',      category: 'action' },
  STORY_ARCHIVE:               { label: 'Archive / Restore Success Story',  module: 'Success Stories', entity: 'Success Story', verb: 'Archive',      category: 'action' },
  STORY_FEATURE:               { label: 'Feature Stories on Landing Page',  module: 'Success Stories', entity: 'Success Story', verb: 'Feature',      category: 'action' },

  // ── Settings ──────────────────────────────────────────────────────────────
  SETTINGS_TOGGLE_MAINTENANCE: { label: 'Toggle Public Maintenance Mode',   module: 'Settings', entity: 'Maintenance Mode', verb: 'Toggle', category: 'action' },

  // ── Active Sessions / Devices — SUPER_ADMIN has these by default; nobody else
  //    does unless a Super Admin explicitly grants them via the Permissions page.
  VIEW_ACTIVE_SESSIONS:        { label: 'View Active Sessions',             module: 'Active Sessions',      category: 'page' },
  SESSION_FORCE_LOGOUT:        { label: 'Force Logout Session',             module: 'Active Sessions', entity: 'Session', verb: 'Force Logout', category: 'action' },
  DEVICE_ASSIGN:                { label: 'Assign Device',                   module: 'Active Sessions', entity: 'Device',  verb: 'Assign',        category: 'action' },
  DEVICE_REVOKE:                { label: 'Revoke Device',                   module: 'Active Sessions', entity: 'Device',  verb: 'Revoke',        category: 'action' },

  // ── Permissions — SUPER_ADMIN has this by default; granting it to someone else
  //    lets them manage staff permissions too (deputized, not a loophole — it
  //    still requires a Super Admin to grant it in the first place).
  PERMISSIONS_MANAGE:          { label: 'Manage Staff Permissions',         module: 'Permissions', entity: 'Staff Permissions', verb: 'Manage', category: 'action' },

  // ── Internal Staff — SUPER_ADMIN has these by default; nobody else does unless
  //    explicitly granted via the Permissions page.
  VIEW_INTERNAL_STAFF:         { label: 'View Internal Staff',              module: 'Internal Staff',       category: 'page' },
  INTERNAL_STAFF_CREATE:       { label: 'Create Internal Staff',            module: 'Internal Staff', entity: 'Internal Staff Account', verb: 'Create', category: 'action' },
  INTERNAL_STAFF_EDIT:         { label: 'Edit Internal Staff',              module: 'Internal Staff', entity: 'Internal Staff Account', verb: 'Edit',   category: 'action' },
  INTERNAL_STAFF_REMOVE:       { label: 'Remove Internal Staff',            module: 'Internal Staff', entity: 'Internal Staff Account', verb: 'Remove', category: 'action' },

  // Internal Staff Salary — monthly pay sheets for office/back-office staff.
  // SUPER_ADMIN has these by default; nobody else does unless explicitly granted.
  VIEW_INTERNAL_STAFF_SALARY:          { label: 'View Internal Staff Salary',           module: 'Internal Staff Salary', category: 'page' },
  INTERNAL_STAFF_SALARY_BUILD:         { label: 'Build Internal Staff Salary Sheet',    module: 'Internal Staff Salary', entity: 'Salary Sheet',  verb: 'Build',    category: 'action' },
  INTERNAL_STAFF_SALARY_FINALIZE:      { label: 'Finalize Internal Staff Salary Sheet', module: 'Internal Staff Salary', entity: 'Salary Sheet',  verb: 'Finalize', category: 'action' },
  INTERNAL_STAFF_SALARY_PRESET_MANAGE: { label: 'Manage Salary Presets',                module: 'Internal Staff Salary', entity: 'Salary Preset', verb: 'Manage',   category: 'action' },
  INTERNAL_STAFF_GOAL_MANAGE:          { label: 'Manage Internal Staff Goals',          module: 'Internal Staff Salary', entity: 'Goal',          verb: 'Manage',   category: 'action' },
  INTERNAL_STAFF_ADVANCE_GIVE:         { label: 'Give Internal Staff Advance',          module: 'Internal Staff Salary', entity: 'Advance',       verb: 'Give',     category: 'action' },
  // Bypasses the proxy-mode coordinator lock (see requireOwnCoordinatorRecord in
  // middleware/authMiddleware.js) — mirrors SALES_VIEW_ALL_RECORDS above, but for
  // the general "coordinator" ownership on service requests/bookings/clients/care
  // profiles created via proxy mode, not just the sales-crediting scope.
  COORDINATOR_VIEW_ALL_RECORDS:        { label: 'View All Coordinator-Locked Records',  module: 'Internal Staff Salary', entity: 'Coordinator Scope', verb: 'View All', category: 'action' },

  // ── Bulk Import ───────────────────────────────────────────────────────────
  BULK_IMPORT_COMMIT:          { label: 'Commit Bulk Import',               module: 'Bulk Import', entity: 'Bulk Import', verb: 'Commit', category: 'action' },

  // ── Upcoming Events / Scheduled Actions ──────────────────────────────────
  SCHEDULED_ACTION_CANCEL:     { label: 'Cancel Scheduled Action',          module: 'Upcoming Events', entity: 'Scheduled Action', verb: 'Cancel',       category: 'action' },
  SCHEDULED_ACTION_EXECUTE_NOW: { label: 'Execute Scheduled Action Now',    module: 'Upcoming Events', entity: 'Scheduled Action', verb: 'Execute Now',  category: 'action' },

  // ── Products ──────────────────────────────────────────────────────────────
  PRODUCT_CREATE:              { label: 'Create Product',                   module: 'Products', entity: 'Product',          verb: 'Create', category: 'action' },
  PRODUCT_EDIT:                { label: 'Edit Product',                     module: 'Products', entity: 'Product',          verb: 'Edit',   category: 'action' },
  // Permanently deleting a catalogue product that was never sold, rented or billed. SUPER_ADMIN has it by
  // default; nobody else does unless a Super Admin grants it on the Permissions page.
  PRODUCT_DELETE:              { label: 'Delete Product Permanently',       module: 'Products', entity: 'Product',          verb: 'Delete', category: 'action' },
  NOTIFICATION_SETTINGS_EDIT:  { label: 'Toggle SMS / WhatsApp Sending',    module: 'Notifications', entity: 'Messaging Switch', verb: 'Toggle', category: 'action' },
  DOCUMENT_REPLACE:            { label: 'Replace Official Documents',       module: 'Documents', entity: 'Document', verb: 'Replace', category: 'action' },
  WHATSAPP_REPLY:              { label: 'Reply on WhatsApp',                module: 'WhatsApp Inbox', entity: 'WhatsApp Message', verb: 'Send', category: 'action' },
  PRODUCT_CATEGORY_MANAGE:     { label: 'Manage Product Categories',        module: 'Products', entity: 'Product Category', verb: 'Manage', category: 'action' },

  // ── Rentals ───────────────────────────────────────────────────────────────
  RENTAL_UNIT_CREATE:          { label: 'Create Rental Unit',                module: 'Rentals', entity: 'Rental Unit',      verb: 'Create',         category: 'action' },
  RENTAL_UNIT_EDIT:            { label: 'Edit Rental Unit Status',          module: 'Rentals', entity: 'Rental Unit',      verb: 'Edit Status',    category: 'action' },
  RENTAL_AGREEMENT_CREATE:     { label: 'Create Rental Agreement',          module: 'Rentals', entity: 'Rental Agreement', verb: 'Create',         category: 'action' },
  RENTAL_UNIT_RETURN:          { label: 'Process Rental Unit Return',       module: 'Rentals', entity: 'Rental Unit',      verb: 'Process Return', category: 'action' },
  RENTAL_DEPOSIT_REFUND:       { label: 'Refund Rental Deposit',            module: 'Rentals', entity: 'Rental Deposit',   verb: 'Refund',         category: 'action' },
  RENTAL_DEPOSIT_FORFEIT:      { label: 'Forfeit Rental Deposit',           module: 'Rentals', entity: 'Rental Deposit',   verb: 'Forfeit',        category: 'action' },

  // ── Recruiters ────────────────────────────────────────────────────────────
  RECRUITER_CREDIT:            { label: 'Credit / Switch Recruiter',        module: 'Recruiters', entity: 'Recruiter', verb: 'Credit/Switch', category: 'action' },

  // ── Salespersons ──────────────────────────────────────────────────────────
  SALESPERSON_CREDIT:          { label: 'Credit / Switch Salesperson',      module: 'Salespersons', entity: 'Salesperson', verb: 'Credit/Switch', category: 'action' },
  // Grants a SALES-role account visibility into every client/booking instead of
  // only the ones assigned to them (see attachSalesScope/requireOwnSalesRecord
  // in middleware/authMiddleware.js). Toggle per staff member via Staff
  // Permissions, or per custom role, to let admins choose per-salesperson.
  SALES_VIEW_ALL_RECORDS:      { label: 'View All Clients & Bookings (Bypass Sales Scope)', module: 'Salespersons', entity: 'Sales Scope', verb: 'View All', category: 'action' },

  // ── Staff Leaves ──────────────────────────────────────────────────────────
  STAFF_LEAVE_APPROVE:         { label: 'Approve Staff Leave',              module: 'Staff Leaves', entity: 'Staff Leave', verb: 'Approve', category: 'action' },
  STAFF_LEAVE_REJECT:          { label: 'Reject Staff Leave',               module: 'Staff Leaves', entity: 'Staff Leave', verb: 'Reject',  category: 'action' },
  STAFF_LEAVE_CREATE:          { label: 'Log Staff Leave (Admin)',          module: 'Staff Leaves', entity: 'Staff Leave', verb: 'Create',  category: 'action' },
  STAFF_LEAVE_REPORT_BACK:     { label: 'Report Staff Back From Leave',     module: 'Staff Leaves', entity: 'Staff Leave', verb: 'Report Back', category: 'action' },

  // ── Bookings — day-to-day operations (SHIFT_BASED/VISITING service delivery) ─
  BOOKING_CONFIRM_DAILY_INVOICE: { label: 'Confirm/Skip Daily or Shift Invoice', module: 'Bookings', entity: 'Shift Occurrence & Invoicing', verb: 'Confirm/Skip Invoice',    category: 'action' },
  BOOKING_WAIVE_SHIFT:         { label: 'Waive Shift Occurrence',           module: 'Bookings', entity: 'Shift Occurrence & Invoicing', verb: 'Waive Shift',             category: 'action' },
  BOOKING_RESCHEDULE_SHIFT:    { label: 'Reschedule Shift Occurrence',      module: 'Bookings', entity: 'Shift Occurrence & Invoicing', verb: 'Reschedule',              category: 'action' },
  BOOKING_CANCEL_RESCHEDULE:   { label: 'Cancel Shift Reschedule',          module: 'Bookings', entity: 'Shift Occurrence & Invoicing', verb: 'Cancel Reschedule',       category: 'action' },
  BOOKING_MARK_OVERDUE:        { label: 'Mark Booking Overdue',             module: 'Bookings', entity: 'Booking',                      verb: 'Mark Overdue',            category: 'action' },
  BOOKING_RESOLVE_OVERDUE:     { label: 'Resolve Booking Overdue',          module: 'Bookings', entity: 'Booking',                      verb: 'Resolve Overdue',         category: 'action' },
  BOOKING_UPDATE_INVOICING_MODE: { label: 'Toggle Invoicing Mode',          module: 'Bookings', entity: 'Shift Occurrence & Invoicing', verb: 'Toggle Invoicing Mode',   category: 'action' },
  ATTENDANCE_RECORD:           { label: 'Record Staff Attendance',          module: 'Bookings', entity: 'Attendance', verb: 'Record',              category: 'action' },
  ATTENDANCE_MARK_ABSENT:      { label: 'Mark Staff Absent',                module: 'Bookings', entity: 'Attendance', verb: 'Mark Absent',         category: 'action' },
  ATTENDANCE_CONFIRM_SALARY:   { label: 'Confirm/Skip Staff Daily Salary',  module: 'Bookings', entity: 'Attendance', verb: 'Confirm/Skip Salary', category: 'action' },
  ATTENDANCE_REVOKE:           { label: 'Revoke Wrongly Paid/Invoiced Day', module: 'Bookings', entity: 'Attendance', verb: 'Revoke',              category: 'action' },
  // Restating a wrong figure on a day that stays paid/invoiced — a lighter act
  // than ATTENDANCE_REVOKE, which cancels the day and returns the money.
  BOOKING_CORRECT_AMOUNT:      { label: 'Correct Invoiced/Paid Amount',     module: 'Bookings', entity: 'Attendance', verb: 'Correct Amount',      category: 'action' },
  ATTENDANCE_CONFIRM_DAY:      { label: 'Confirm Day (Attendance + Salary + Invoice)', module: 'Bookings', entity: 'Attendance', verb: 'Confirm Day', category: 'action' },
  // Undoing an accidental skip — puts a SKIPPED day back to undecided. Moves no money
  // (paid/invoiced days use ATTENDANCE_REVOKE / BOOKING_CORRECT_AMOUNT instead).
  // Super admin only until granted on the Permissions page; in no role template.
  ATTENDANCE_REOPEN_DAY:       { label: 'Reopen a Skipped Staff Salary Day', module: 'Bookings', entity: 'Attendance', verb: 'Reopen Salary Day', category: 'action' },
  INVOICE_REOPEN_DAY:          { label: 'Reopen a Skipped Client Invoice Day', module: 'Bookings', entity: 'Shift Occurrence & Invoicing', verb: 'Reopen Invoice Day', category: 'action' },
  // Moving a shift-based booking's start date earlier so the missed days can be confirmed.
  // Moves no money itself; super admin only until it is granted to other roles.
  BOOKING_CHANGE_START_DATE:   { label: 'Correct Booking Start Date',       module: 'Bookings', entity: 'Booking', verb: 'Correct Start Date',    category: 'action' },
  // Re-dating a booking that has not started yet (staff still scheduled). Moves no money.
  BOOKING_CHANGE_SCHEDULED_START: { label: 'Change Start Date of Not-Started Booking', module: 'Bookings', entity: 'Booking', verb: 'Change Start Date', category: 'action' },
  // Moving a recorded live-in swap to another day. Reverses/pays staff for the days that
  // change hands. Super admin only until granted on the Permissions page; in no role template.
  BOOKING_MOVE_HANDOFF:        { label: 'Move a Staff Swap to Another Day', module: 'Bookings', entity: 'Staff Assignment', verb: 'Move Swap Date', category: 'action' },
  // Keeping a logged-out live-in staff member on past the swap (or undoing that). Pays staff
  // and can charge the client a second time per day. Super admin only until granted; in no role template.
  BOOKING_CORRECT_LOGOUT:      { label: 'Correct a Staff Log-out Date',     module: 'Bookings', entity: 'Staff Assignment', verb: 'Correct Log-out Date', category: 'action' },
  // The three below are super admin only until granted on the Permissions page; in no role template.
  // Adding days pays staff and invoices the client, so it also needs the two confirm permissions above.
  BOOKING_ADD_CLOSED_DAYS:     { label: 'Add Days to a Closed Booking',     module: 'Bookings', entity: 'Booking', verb: 'Add Days After Closing', category: 'action' },
  // Brings a completed or terminated booking back as Paused. Moves no money.
  BOOKING_REOPEN:              { label: 'Reopen a Closed Booking',          module: 'Bookings', entity: 'Booking', verb: 'Reopen', category: 'action' },
  // Puts a revoked day's staff pay and/or client invoice back. Moves money both ways.
  ATTENDANCE_UNDO_REVOKE:      { label: 'Undo a Revoked Day',               module: 'Bookings', entity: 'Attendance', verb: 'Undo Revoke', category: 'action' },
  // Opens the Charges to approve list and decides on it. Super admin only until granted; in no role template.
  // Nobody can decide on a charge they quoted or billed themselves (super admins excepted).
  BILLING_APPROVE:             { label: 'Approve or Reject Held Transport Charges', module: 'Quotations', entity: 'Quotation', verb: 'Approve Held Charges', category: 'action' },
  LEDGER_HEALTH_MANAGE:        { label: 'Run Ledger Health Check & Acknowledge Findings', module: 'Ledger Health', entity: 'Ledger Health', verb: 'Run / Acknowledge', category: 'action' },
};

// Role templates — pre-built permission sets shown in the Super Admin UI.
// These are config only; they are NOT enforced server-side.
// The super admin selects one as a starting point, then customises before saving.
const ROLE_TEMPLATES = {
  COORDINATOR: [
    'VIEW_DASHBOARD', 'VIEW_BOOKINGS', 'VIEW_SERVICE_REQUESTS', 'VIEW_TERMINATION_REQUESTS',
    'VIEW_ADVANCE_REQUESTS', 'VIEW_WORKER_VERIFICATIONS', 'VIEW_CHANGE_REQUESTS',
    'VIEW_USER_MANAGEMENT', 'VIEW_PATIENTS', 'VIEW_QUOTATIONS', 'VIEW_STATEMENTS',
    'VIEW_STAFF_REVIEWS', 'VIEW_ACTIVITY_LOG',
    'VIEW_INVOICES', 'VIEW_RECEIPTS', 'VIEW_PRODUCTS', 'VIEW_RENTALS', 'VIEW_BANK_ACCOUNTS',
    'VIEW_RECRUITERS', 'VIEW_SALESPERSONS', 'VIEW_STAFF_LEAVES',
    'VIEW_BULK_IMPORT', 'VIEW_UPCOMING_EVENTS', 'VIEW_TRANSACTIONS',
    'BOOKING_RECORD_PAYMENT', 'BOOKING_VERIFY_PAYMENT', 'BOOKING_REJECT_PAYMENT',
    'BOOKING_WALLET_PAYOFF', 'INVOICE_PAY_FROM_WALLET', 'BOOKING_SWAP_STAFF', 'BOOKING_APPROVE_TERMINATION',
    'BOOKING_ADD_NOTE', 'BOOKING_EDIT_NOTE', 'BOOKING_DELETE_NOTE',
    'BOOKING_SEND_STATEMENT', 'BOOKING_SEND_STAFF_PROFILE', 'BOOKING_EXTEND', 'BOOKING_COMPLETE', 'BOOKING_TERMINATE',
    'BOOKING_CONVERT_FROM_LEAD', 'BOOKING_PAUSE', 'BOOKING_RESUME',
    'BOOKING_FORCE_STOP', 'BOOKING_MANAGE_SHIFT_PATTERN', 'BOOKING_UPDATE_HOSPITALIZATION',
    'BOOKING_UPDATE_RATE', 'BOOKING_CHANGE_SCHEDULED_START',
    'ASSIGNMENT_ASSIGN', 'ASSIGNMENT_UPDATE', 'ASSIGNMENT_COMPLETE',
    'SERVICE_REQUEST_CREATE', 'SERVICE_REQUEST_EDIT', 'SERVICE_REQUEST_CONVERT',
    'SERVICE_REQUEST_SEND_CANDIDATE', 'SERVICE_REQUEST_ASSIGN_COORDINATOR',
    'QUOTATION_CREATE', 'QUOTATION_EDIT', 'QUOTATION_EDIT_LINE_ITEMS', 'QUOTATION_SEND', 'QUOTATION_ACCEPT',
    'QUOTATION_RECORD_PAYMENT', 'QUOTATION_VERIFY_PAYMENT', 'QUOTATION_REJECT_PAYMENT',
    'PRESET_CREATE', 'PRESET_EDIT', 'PRESET_DELETE',
    'ADVANCE_APPROVE', 'ADVANCE_REJECT',
    'CLIENT_EDIT', 'CLIENT_RECORD_PAYMENT', 'CLIENT_SEND_STATEMENT',
    'CLIENT_ADD_NOTE', 'CLIENT_EDIT_NOTE', 'CLIENT_DELETE_NOTE',
    'CLIENT_SEND_REG_FEE_INVOICE', 'CLIENT_WAIVE_REG_FEE', 'CLIENT_PROXY_CREATE', 'WALKIN_CUSTOMER_CREATE',
    'STAFF_EDIT', 'STAFF_DEACTIVATE', 'STAFF_REACTIVATE', 'STAFF_PORTAL_ACCESS',
    'STAFF_PROXY_CREATE', 'STAFF_ADD_NOTE', 'STAFF_EDIT_NOTE', 'STAFF_DELETE_NOTE',
    'APPLICATION_ACCEPT', 'APPLICATION_REJECT', 'APPLICATION_UPDATE',
    'CHANGE_REQUEST_CLAIM', 'CHANGE_REQUEST_APPROVE', 'CHANGE_REQUEST_REJECT',
    'TERMINATION_APPROVE', 'TERMINATION_REJECT',
    'PATIENT_CREATE', 'PATIENT_EDIT', 'PATIENT_DELETE',
    'STATEMENT_SEND', 'STATEMENT_DELETE', 'TRANSACTION_ADD_MANUAL',
    'INVOICE_CREATE_FROM_QUOTE', 'INVOICE_RESEND', 'INVOICE_RECORD_PAYMENT', 'INVOICE_EDIT_AMOUNT', 'INVOICE_EDIT_DATE', 'INVOICE_CANCEL',
    'RECEIPT_SEND',
    'REVIEW_TOGGLE_VISIBILITY', 'REVIEW_SEND_REQUEST', 'REVIEW_APPROVE', 'REVIEW_EDIT', 'REVIEW_DELETE',
    'BULK_IMPORT_COMMIT', 'SCHEDULED_ACTION_CANCEL', 'SCHEDULED_ACTION_EXECUTE_NOW',
    'BOOKING_CONFIRM_DAILY_INVOICE', 'BOOKING_WAIVE_SHIFT', 'BOOKING_RESCHEDULE_SHIFT',
    'BOOKING_CANCEL_RESCHEDULE', 'BOOKING_MARK_OVERDUE', 'BOOKING_RESOLVE_OVERDUE',
    'BOOKING_UPDATE_INVOICING_MODE',
    'ATTENDANCE_RECORD', 'ATTENDANCE_MARK_ABSENT', 'ATTENDANCE_CONFIRM_SALARY', 'ATTENDANCE_CONFIRM_DAY',
    'BOOKING_CORRECT_AMOUNT',
    'PRODUCT_CREATE', 'PRODUCT_EDIT', 'PRODUCT_CATEGORY_MANAGE',
    'RENTAL_UNIT_CREATE', 'RENTAL_UNIT_EDIT', 'RENTAL_AGREEMENT_CREATE', 'RENTAL_UNIT_RETURN',
    'RENTAL_DEPOSIT_REFUND', 'RENTAL_DEPOSIT_FORFEIT',
    'RECRUITER_CREDIT', 'SALESPERSON_CREDIT',
    'STAFF_LEAVE_APPROVE', 'STAFF_LEAVE_REJECT', 'STAFF_LEAVE_CREATE', 'STAFF_LEAVE_REPORT_BACK',
    'VIEW_COMPLAINTS', 'COMPLAINT_CREATE_ON_BEHALF', 'COMPLAINT_ASSIGN', 'COMPLAINT_RESOLVE',
    'COMPLAINT_ESCALATE', 'STAFF_ISSUE_WARNING',
  ],
  ACCOUNTS: [
    'VIEW_DASHBOARD', 'VIEW_BOOKINGS', 'VIEW_USER_MANAGEMENT', 'VIEW_QUOTATIONS',
    'VIEW_TRANSACTIONS', 'VIEW_FINANCIAL', 'VIEW_STATEMENTS', 'VIEW_BANK_ACCOUNTS',
    'VIEW_ADVANCE_REQUESTS', 'VIEW_ACTIVITY_LOG', 'VIEW_VENDORS', 'VIEW_CHANGE_REQUESTS',
    'VIEW_TERMINATION_REQUESTS',
    'CHANGE_REQUEST_CLAIM', 'CHANGE_REQUEST_APPROVE', 'CHANGE_REQUEST_REJECT',
    'VIEW_INVOICES', 'VIEW_RECEIPTS', 'VIEW_PRODUCTS', 'VIEW_RENTALS', 'VIEW_UPCOMING_EVENTS',
    'VIEW_PATIENTS', 'PATIENT_DELETE',
    'BOOKING_RECORD_PAYMENT', 'BOOKING_VERIFY_PAYMENT', 'BOOKING_REJECT_PAYMENT',
    'BOOKING_WALLET_PAYOFF', 'INVOICE_PAY_FROM_WALLET', 'BOOKING_ADD_NOTE', 'BOOKING_EDIT_NOTE',
    'BOOKING_UPDATE_HOSPITALIZATION', 'BOOKING_EXTEND', 'BOOKING_UPDATE_RATE',
    'QUOTATION_EDIT', 'QUOTATION_EDIT_LINE_ITEMS', 'QUOTATION_SEND',
    'QUOTATION_RECORD_PAYMENT', 'QUOTATION_VERIFY_PAYMENT', 'QUOTATION_REJECT_PAYMENT',
    'QUOTATION_ACCEPT',
    'ADVANCE_APPROVE', 'ADVANCE_REJECT', 'ADVANCE_UPDATE_THRESHOLD',
    'CLIENT_EDIT', 'CLIENT_RECORD_PAYMENT', 'CLIENT_SEND_STATEMENT', 'CLIENT_SEND_REG_FEE_INVOICE',
    'CLIENT_WAIVE_REG_FEE', 'CLIENT_ADD_NOTE', 'CLIENT_EDIT_NOTE', 'WALKIN_CUSTOMER_CREATE',
    'STAFF_CREATE_PAYOUT', 'STAFF_APPLY_DEDUCTION', 'STAFF_APPLY_BONUS', 'STAFF_DEACTIVATE', 'STAFF_REACTIVATE', 'STAFF_PORTAL_ACCESS',
    'STAFF_ADD_BANK_ACCOUNT', 'STAFF_EDIT_BANK_ACCOUNT', 'STAFF_DELETE_BANK_ACCOUNT',
    'STAFF_EXPORT_SALARY', 'STAFF_NOTIFY_SALARY',
    'TRANSACTION_ADD_MANUAL',
    'STATEMENT_SEND', 'STATEMENT_DELETE',
    'INVOICE_CREATE_FROM_QUOTE', 'INVOICE_RESEND', 'INVOICE_RECORD_PAYMENT', 'INVOICE_EDIT_AMOUNT', 'INVOICE_EDIT_DATE', 'INVOICE_CANCEL',
    'RECEIPT_SEND',
    'BANK_ACCOUNT_CREATE', 'BANK_ACCOUNT_EDIT', 'BANK_ACCOUNT_DEACTIVATE', 'BANK_ACCOUNT_TRANSFER',
    'PETTY_CASH_RECORD_TRANSACTION',
    'VENDOR_CREATE', 'VENDOR_EDIT', 'VENDOR_RECORD_BILL', 'VENDOR_PAY_BILL',
    'BOOKING_CONFIRM_DAILY_INVOICE', 'BOOKING_WAIVE_SHIFT', 'BOOKING_RESCHEDULE_SHIFT',
    'BOOKING_CANCEL_RESCHEDULE', 'BOOKING_MARK_OVERDUE', 'BOOKING_RESOLVE_OVERDUE',
    'BOOKING_UPDATE_INVOICING_MODE',
    'ATTENDANCE_RECORD', 'ATTENDANCE_MARK_ABSENT', 'ATTENDANCE_CONFIRM_SALARY', 'ATTENDANCE_CONFIRM_DAY',
    'BOOKING_CORRECT_AMOUNT',
    'PRODUCT_CREATE', 'PRODUCT_EDIT', 'PRODUCT_CATEGORY_MANAGE',
    'RENTAL_UNIT_CREATE', 'RENTAL_UNIT_EDIT', 'RENTAL_AGREEMENT_CREATE', 'RENTAL_UNIT_RETURN',
    'RENTAL_DEPOSIT_REFUND', 'RENTAL_DEPOSIT_FORFEIT',
    'VIEW_COMPLAINTS', 'COMPLAINT_RESOLVE', 'COMPLAINT_ESCALATE',
  ],
  FRONTDESK: [
    'VIEW_CASH_REGISTER', 'CASH_REGISTER_OPERATE',
    'VIEW_USER_MANAGEMENT', 'VIEW_BOOKINGS', 'VIEW_SERVICE_REQUESTS', 'VIEW_PATIENTS',
    'VIEW_QUOTATIONS', 'VIEW_INVOICES', 'VIEW_RECEIPTS', 'VIEW_PRODUCTS', 'VIEW_RENTALS',
    'CLIENT_RECORD_PAYMENT', 'QUOTATION_RECORD_PAYMENT', 'INVOICE_RECORD_PAYMENT', 'BOOKING_RECORD_PAYMENT',
    'WALKIN_CUSTOMER_CREATE', 'CLIENT_PROXY_CREATE', 'PATIENT_CREATE',
    'SERVICE_REQUEST_CREATE',
    'RECEIPT_SEND', 'CLIENT_ADD_NOTE',
    'VIEW_COMPLAINTS', 'COMPLAINT_CREATE_ON_BEHALF', 'COMPLAINT_ESCALATE',
  ],
  SALES: [
    'VIEW_DASHBOARD', 'VIEW_BOOKINGS', 'VIEW_QUOTATIONS', 'VIEW_USER_MANAGEMENT',
    'QUOTATION_CREATE', 'QUOTATION_EDIT', 'QUOTATION_EDIT_LINE_ITEMS', 'QUOTATION_SEND',
    'CLIENT_ADD_NOTE',
  ],
};

const VALID_KEYS = new Set(Object.keys(PERMISSIONS));

module.exports = { PERMISSIONS, ROLE_TEMPLATES, VALID_KEYS };
