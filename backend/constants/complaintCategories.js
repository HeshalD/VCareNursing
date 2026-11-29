// Complaint categories — single source of truth on the backend.
// Mirrored for the UI in client/src/constants/complaintCategories.js; keep the codes in sync.
//
// links: which related records the client form asks for.
//   required → the complaint can't be submitted without it
//   optional → shown, may be left empty
// SAFETY is always URGENT and alerts every super-admin immediately.

const CATEGORIES = {
  STAFF_CONDUCT: {
    label: 'Care staff – conduct & care',
    priority: 'HIGH',
    links: { booking: 'required', staff: 'required' },
    subcategories: {
      BEHAVIOUR: 'Rude or disrespectful behaviour',
      NEGLIGENCE: 'Negligence or poor quality of care',
      MISCONDUCT: 'Theft, damage or asking for money',
      SKILL_MISMATCH: 'Not qualified for the care needed',
      PRIVACY: 'Shared private information',
    },
  },
  STAFF_ATTENDANCE: {
    label: 'Care staff – attendance & scheduling',
    priority: 'NORMAL',
    links: { booking: 'required', staff: 'optional' },
    subcategories: {
      LATE_ABSENT: 'Late, absent or left early',
      FREQUENT_SWAPS: 'Staff changed too often or without notice',
      NO_LEAVE_COVER: 'No replacement during staff leave',
      CHANGE_REQUEST_IGNORED: 'My request to change staff was ignored',
      SHIFT_NOT_FOLLOWED: 'Shift times not followed',
    },
  },
  BILLING: {
    label: 'Billing & payments',
    priority: 'NORMAL',
    links: { invoice: 'optional', booking: 'optional' },
    subcategories: {
      WRONG_AMOUNT: 'Wrong invoice amount or rate',
      BILLED_NO_SERVICE: 'Billed for days with no service',
      PAYMENT_NOT_RECORDED: 'My payment was not recorded / no receipt',
      WALLET_REFUND: 'Wallet balance or refund problem',
      STATEMENT_FEES: 'Statement, registration fee or other charge',
    },
  },
  BOOKING: {
    label: 'Bookings & quotations',
    priority: 'NORMAL',
    links: { booking: 'optional', quote: 'optional' },
    subcategories: {
      QUOTE_MISMATCH: 'Service differs from the quotation',
      START_DELAY: 'Service started late / staff not assigned',
      PAUSE_TERMINATION: 'Pause, resume or cancellation not handled',
      WRONG_DETAILS: 'Wrong booking details (date, patient, address)',
    },
  },
  PRODUCT_RENTAL: {
    label: 'Products, rentals & delivery',
    priority: 'NORMAL',
    links: { product: 'optional', rental: 'optional' },
    subcategories: {
      DEFECTIVE_WRONG_ITEM: 'Defective or wrong product',
      RENTAL_FAULTY: 'Rental equipment faulty',
      DELIVERY_PICKUP: 'Late delivery or pickup',
      DEPOSIT_REFUND: 'Rental deposit not refunded',
      MEDICINE_DELIVERY: 'Medicine delivery problem',
    },
  },
  OTHER_SERVICE: {
    label: 'Ambulance, lab & doctor visits',
    priority: 'NORMAL',
    links: {},
    subcategories: {
      AMBULANCE: 'Ambulance late or unavailable',
      HOME_LAB: 'Home lab sample or report delay',
      DOCTOR_VISIT: 'Doctor visit problem',
    },
  },
  ADMIN_SERVICE: {
    label: 'Office & customer service',
    priority: 'NORMAL',
    links: {},
    subcategories: {
      OFFICE_STAFF: 'Office staff rude or unhelpful',
      SLOW_RESPONSE: 'Slow response or no callback',
      SALESPERSON: 'Wrong information from a salesperson',
      CASH_NO_RECEIPT: 'Paid cash but got no receipt',
      NOTIFICATIONS: 'Wrong, missing or too many messages',
    },
  },
  PORTAL: {
    label: 'Client portal & app',
    priority: 'LOW',
    links: {},
    subcategories: {
      LOGIN_OTP: 'Cannot log in / OTP not received',
      WRONG_DATA: 'Wrong information shown',
      PDF_DOWNLOAD: 'Cannot download a document',
    },
  },
  SAFETY: {
    label: 'Abuse or safety incident',
    priority: 'URGENT',
    links: { booking: 'optional', staff: 'optional' },
    subcategories: {
      ABUSE: 'Abuse (physical, verbal or emotional)',
      SAFETY_INCIDENT: 'Safety incident or injury',
    },
  },
  OTHER: {
    label: 'Other',
    priority: 'NORMAL',
    links: { booking: 'optional' },
    subcategories: {},
  },
};

const PRIORITIES = ['LOW', 'NORMAL', 'HIGH', 'URGENT'];
const OPEN_STATUSES = ['OPEN', 'IN_REVIEW', 'ESCALATED'];
const OUTCOMES = ['UPHELD', 'PARTIALLY_UPHELD', 'NOT_UPHELD'];

const ACTION_TYPES = {
  STAFF_SWAP: 'Staff swapped',
  ATTENDANCE_EDIT: 'Attendance times corrected',
  DAY_REVOKE: 'Billed day revoked',
  AMOUNT_CORRECTION: 'Amount corrected',
  RATE_CHANGE: 'Rate changed',
  PAYMENT_EDIT: 'Payment edited',
  PAYMENT_RECORDED: 'Payment recorded',
  RECEIPT_REISSUE: 'Receipt reissued',
  INVOICE_CANCEL: 'Invoice cancelled',
  BOOKING_PAUSE: 'Booking paused',
  BOOKING_RESUME: 'Booking resumed',
  BOOKING_TERMINATE: 'Booking terminated',
  START_DATE_CHANGE: 'Start date changed',
  QUOTE_EDIT: 'Quotation edited',
  GOODWILL_CREDIT: 'Goodwill credit',
  STAFF_WARNING: 'Staff warning issued',
  STAFF_DEACTIVATE: 'Staff account deactivated',
  SALESPERSON_REASSIGN: 'Salesperson reassigned',
  RENTAL_RETURN: 'Rental unit returned / replaced',
  DEPOSIT_REFUND: 'Deposit refunded',
  FORWARDED_TO_TECH: 'Forwarded to tech team',
  OTHER: 'Other action',
};

module.exports = { CATEGORIES, PRIORITIES, OPEN_STATUSES, OUTCOMES, ACTION_TYPES };
