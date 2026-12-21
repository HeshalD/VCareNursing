// cron/regFeeExpiry.js
// Runs every minute (and once at start-up), so a membership shows as EXPIRED as soon as its date
// passes everywhere the status is read. Membership (the client registration fee) is valid for
// 365 days from payment or waiver. Any client_profiles row that's PAID or
// WAIVED and past its reg_fee_expires_at gets flipped to EXPIRED — a distinct
// terminal state from PENDING (a client who never paid) — so they show up
// again in the admin's
// "Registration Fees" queue (AdminInvoicesPage) for manual re-invoicing, with
// the UI able to tell "never registered" and "membership lapsed" apart.
//
// Deliberately NOT automatic re-invoicing: per product decision, expiry only
// resets status; an admin decides when/whether to send the next invoice.
//
// reg_fee_paid_at / reg_fee_expires_at are deliberately left in place (not
// nulled) so the UI can still show "last paid on X, expired on Y" — every
// other status transition (updateRegFeeStatus, verifyRegFeePayment,
// settleRegistrationFee) already overwrites both whenever the fee is next
// paid, so nothing needs to reset them proactively here.
// reg_fee_invoiced_at / reg_fee_receipt_url / client_reg_fee_invoices history
// are also left untouched — this only resets the "is currently a paid member" state.
const cron = require('node-cron');
const db = require('../config/db');
const { logActivity } = require('../utils/activityLogger');

// One indexed statement (idx_client_profiles_reg_fee_expires_at): a client flipped by one run is no
// longer PAID/WAIVED for the next, so overlapping runs never log it twice.
const expireDueMemberships = async (runner = db) => (await runner.query(
  `UPDATE client_profiles
   SET reg_fee_status = 'EXPIRED', is_registration_fee_paid = false
   WHERE reg_fee_status IN ('PAID', 'WAIVED') AND reg_fee_expires_at IS NOT NULL AND reg_fee_expires_at <= NOW()
   RETURNING client_profile_id, full_name`
)).rows;

const runRegFeeExpiry = async () => {
  try {
    const expired = await expireDueMemberships();
    for (const row of expired) {
      console.log(`Membership expired for client ${row.client_profile_id} — reset to EXPIRED`);
      logActivity({
        actorUserId: null,
        actorName: 'System (Membership Expiry Cron)',
        actorRole: 'SYSTEM',
        actionType: 'REG_FEE_MEMBERSHIP_EXPIRED',
        entityType: 'CLIENT',
        entityId: row.client_profile_id,
        details: { client_name: row.full_name },
      }).catch((e) => console.error('Activity log error:', e.message));
    }
  } catch (error) {
    console.error('Registration fee expiry cron error:', error);
  }
};

const startRegFeeExpiry = () => {
  runRegFeeExpiry();
  cron.schedule('* * * * *', runRegFeeExpiry);
};

module.exports = startRegFeeExpiry;
module.exports.runRegFeeExpiry = runRegFeeExpiry;
module.exports.expireDueMemberships = expireDueMemberships;
