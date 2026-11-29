// middleware/complaintLink.js
// Links an existing corrective action (swap, revoke, correct amount, ...) to a complaint
// WITHOUT touching the action's controller.
//
// The admin UI opens these screens from a complaint with ?complaint=<id>; while that is
// active, the API client sends an `X-Complaint-Id` header. When the action succeeds
// (2xx JSON response), a complaint_actions row + timeline entry is written.
//
// The link is written after the action has committed, so a failed link never undoes the
// action; it's logged and the admin can add it manually from the complaint page.
//
// Usage in a route:  complaintLink('STAFF_SWAP', describeBooking('Staff swapped'))

const db = require('../config/db');
const { linkComplaintActionSafe } = require('../services/complaintService');

const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function complaintLink(actionType, describe) {
  return (req, res, next) => {
    const complaintId = req.headers['x-complaint-id'];
    if (!complaintId || !uuidRe.test(complaintId)) return next();

    const originalJson = res.json.bind(res);
    res.json = (body) => {
      if (res.statusCode >= 200 && res.statusCode < 300) {
        Promise.resolve()
          .then(() => describe(req, body))
          .then((d) => linkComplaintActionSafe({
            complaintId,
            actionType,
            entityType: d?.entityType || null,
            entityId: d?.entityId || null,
            summary: d?.summary,
            amount: d?.amount ?? null,
            user: req.user,
          }))
          .catch((err) => console.error(`complaintLink(${actionType}) failed:`, err.message));
      }
      return originalJson(body);
    };
    next();
  };
}

// ── Describers ────────────────────────────────────────────────────────────────

async function bookingCode(bookingId) {
  if (!bookingId) return null;
  const r = await db.query(`SELECT booking_code FROM bookings WHERE booking_id = $1`, [bookingId]);
  return r.rows[0]?.booking_code || null;
}

async function staffName(staffProfileId) {
  if (!staffProfileId) return null;
  const r = await db.query(`SELECT full_name, staff_code FROM staff_profiles WHERE staff_profile_id = $1`, [staffProfileId]);
  const s = r.rows[0];
  return s ? `${s.full_name}${s.staff_code ? ` (${s.staff_code})` : ''}` : null;
}

const fmtDate = (d) => (d ? String(d).slice(0, 10) : null);

// "<label> on BK-00346" plus an optional detail.
const onBooking = (label, detail = () => null) => async (req, body) => {
  const code = await bookingCode(req.params.booking_id);
  const extra = await detail(req, body);
  return {
    entityType: 'BOOKING',
    entityId: req.params.booking_id,
    summary: `${label}${code ? ` on ${code}` : ''}${extra ? ` — ${extra}` : ''}`,
  };
};

const describers = {
  swap: onBooking('Staff swapped', async (req) => {
    const b = req.body || {};
    const incoming = await staffName(b.new_staff_id);
    const from = fmtDate(b.new_staff_start_date);
    return [incoming && `new staff ${incoming}`, from && `from ${from}`].filter(Boolean).join(', ') || null;
  }),
  attendanceTime: onBooking('Attendance times corrected', (req) => fmtDate(req.body?.service_date)),
  revoke: onBooking('Billed day(s) revoked', (req) => {
    const b = req.body || {};
    const days = Array.isArray(b.targets) ? [...new Set(b.targets.map((t) => fmtDate(t?.service_date)).filter(Boolean))] : [];
    const settle = b.settlement_action;
    return [days.length && `${days.join(', ')}`, settle && `settled by ${String(settle).toLowerCase().replace(/_/g, ' ')}`].filter(Boolean).join(', ') || null;
  }),
  invoiceDayAmount: onBooking('Invoice amount corrected', (req) => {
    const amt = req.body?.new_amount;
    return [fmtDate(req.params.service_date), amt != null && `new amount Rs. ${Number(amt).toLocaleString('en-LK')}`].filter(Boolean).join(', ');
  }),
  bulkCorrection: onBooking('Amounts corrected (bulk)'),
  rates: onBooking('Rates changed', (req) => {
    const r = req.body?.daily_rate ?? req.body?.shift_rate;
    return r != null && r !== '' ? `client rate Rs. ${Number(r).toLocaleString('en-LK')}` : null;
  }),
  pause: onBooking('Booking paused'),
  resume: onBooking('Booking resumed'),
  terminate: onBooking('Booking terminated'),
  scheduledStart: onBooking('Start date changed', (req) => fmtDate(req.body?.new_start_date) && `new start ${fmtDate(req.body.new_start_date)}`),
  invoiceAmount: async (req) => {
    const r = await db.query(`SELECT invoice_code FROM invoices WHERE invoice_id = $1`, [req.params.invoice_id]);
    const amt = req.body?.new_amount;
    return {
      entityType: 'INVOICE', entityId: req.params.invoice_id,
      summary: `Invoice ${r.rows[0]?.invoice_code || ''} amount corrected${amt != null ? ` to Rs. ${Number(amt).toLocaleString('en-LK')}` : ''}`.trim(),
    };
  },
  invoiceCancel: async (req) => {
    const r = await db.query(`SELECT invoice_code FROM invoices WHERE invoice_id = $1`, [req.params.invoice_id]);
    return { entityType: 'INVOICE', entityId: req.params.invoice_id, summary: `Invoice ${r.rows[0]?.invoice_code || ''} cancelled` };
  },
  receiptEdit: async (req) => ({
    entityType: 'RECEIPT', entityId: req.params.receipt_id, summary: 'Payment edited — receipt voided and reissued',
  }),
  paymentRecorded: async (req) => {
    const amt = req.body?.total_amount;
    return {
      entityType: 'CLIENT', entityId: req.params.client_id,
      summary: `Payment recorded${amt ? ` — Rs. ${Number(amt).toLocaleString('en-LK')}` : ''}`,
    };
  },
  staffDeactivate: async (req) => ({
    entityType: 'STAFF', entityId: req.params.staff_profile_id,
    summary: `Staff account deactivated — ${(await staffName(req.params.staff_profile_id)) || 'staff member'}`,
  }),
  rentalReturn: async (req) => ({
    entityType: 'RENTAL_AGREEMENT', entityId: req.params.rental_agreement_id, summary: 'Rental unit returned / replaced',
  }),
  depositRefund: async (req) => ({
    entityType: 'DEPOSIT', entityId: req.params.deposit_id, summary: 'Rental deposit refunded',
  }),
};

module.exports = { complaintLink, describers };
