// Mirror of backend/constants/complaintCategories.js — keep the codes in sync.
// The backend is the authority (it validates and forces SAFETY → URGENT); this file only
// drives the forms and labels.
import {
  UserX, Clock, CreditCard, CalendarDays, Package, Ambulance,
  Building2, Monitor, ShieldAlert, PenLine,
} from 'lucide-react';

export const COMPLAINT_CATEGORIES = {
  STAFF_CONDUCT: {
    label: 'Care staff – conduct & care',
    short: 'Staff conduct',
    icon: UserX,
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
    short: 'Staff attendance',
    icon: Clock,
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
    short: 'Billing',
    icon: CreditCard,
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
    short: 'Booking',
    icon: CalendarDays,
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
    short: 'Product / rental',
    icon: Package,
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
    short: 'Other service',
    icon: Ambulance,
    links: {},
    subcategories: {
      AMBULANCE: 'Ambulance late or unavailable',
      HOME_LAB: 'Home lab sample or report delay',
      DOCTOR_VISIT: 'Doctor visit problem',
    },
  },
  ADMIN_SERVICE: {
    label: 'Office & customer service',
    short: 'Office / service',
    icon: Building2,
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
    short: 'Portal',
    icon: Monitor,
    links: {},
    subcategories: {
      LOGIN_OTP: 'Cannot log in / OTP not received',
      WRONG_DATA: 'Wrong information shown',
      PDF_DOWNLOAD: 'Cannot download a document',
    },
  },
  SAFETY: {
    label: 'Abuse or safety incident',
    short: 'Safety',
    icon: ShieldAlert,
    links: { booking: 'optional', staff: 'optional' },
    subcategories: {
      ABUSE: 'Abuse (physical, verbal or emotional)',
      SAFETY_INCIDENT: 'Safety incident or injury',
    },
  },
  OTHER: {
    label: 'Other',
    short: 'Other',
    icon: PenLine,
    links: { booking: 'optional' },
    subcategories: {},
  },
};

export const categoryLabel = (code) => COMPLAINT_CATEGORIES[code]?.label || code;
export const categoryShort = (code) => COMPLAINT_CATEGORIES[code]?.short || code;
export const subcategoryLabel = (cat, sub) => COMPLAINT_CATEGORIES[cat]?.subcategories?.[sub] || sub || '';

// What the client sees (ESCALATED is already mapped to IN_REVIEW by the API).
export const CLIENT_STATUS = {
  OPEN: { label: 'Submitted', cls: 'bg-slate-100 text-slate-700' },
  IN_REVIEW: { label: 'Being reviewed', cls: 'bg-blue-50 text-blue-700' },
  RESOLVED: { label: 'Resolved — please confirm', cls: 'bg-amber-50 text-amber-800' },
  REJECTED: { label: 'Closed — not upheld', cls: 'bg-slate-100 text-slate-600' },
  CLOSED: { label: 'Closed', cls: 'bg-emerald-50 text-emerald-700' },
};

export const ADMIN_STATUS = {
  OPEN: { label: 'Open', cls: 'bg-slate-100 text-slate-700' },
  IN_REVIEW: { label: 'In review', cls: 'bg-blue-50 text-blue-700' },
  ESCALATED: { label: 'Escalated', cls: 'bg-purple-50 text-purple-700' },
  RESOLVED: { label: 'Resolved', cls: 'bg-amber-50 text-amber-800' },
  REJECTED: { label: 'Rejected', cls: 'bg-slate-100 text-slate-600' },
  CLOSED: { label: 'Closed', cls: 'bg-emerald-50 text-emerald-700' },
};

export const PRIORITY = {
  URGENT: { label: 'Urgent', cls: 'bg-red-600 text-white' },
  HIGH: { label: 'High', cls: 'bg-orange-100 text-orange-800' },
  NORMAL: { label: 'Normal', cls: 'bg-slate-100 text-slate-700' },
  LOW: { label: 'Low', cls: 'bg-slate-50 text-slate-500' },
};

export const OUTCOME_LABEL = {
  UPHELD: 'Upheld',
  PARTIALLY_UPHELD: 'Partially upheld',
  NOT_UPHELD: 'Not upheld',
};

export const ACTION_TYPES = {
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

export const fmtDateTime = (d) => (d ? new Date(d).toLocaleString('en-GB', {
  day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit',
}) : '—');
export const fmtDate = (d) => (d ? new Date(d).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' }) : '—');

// "in 2h", "8h late", "1d 4h"
export function dueLabel(due) {
  if (!due) return '';
  const ms = new Date(due).getTime() - Date.now();
  const abs = Math.abs(ms);
  const h = Math.floor(abs / 3600000);
  const d = Math.floor(h / 24);
  const txt = d >= 1 ? `${d}d ${h % 24}h` : h >= 1 ? `${h}h` : `${Math.max(1, Math.floor(abs / 60000))}m`;
  return ms >= 0 ? `in ${txt}` : `${txt} late`;
}
