// cron/complaintSla.js — hourly complaint housekeeping. Touches complaint rows only
// (no ledger, invoice or staff side effects), so it is safe to run against a prod copy.
//   1. Overdue reminder: open complaints past sla_due_at that haven't been flagged yet →
//      email the owner + super-admins once, and write a SYSTEM timeline row.
//   2. Auto-close: RESOLVED / REJECTED complaints older than complaint_auto_close_days → CLOSED.
const cron = require('node-cron');
const db = require('../config/db');
const { getComplaintSettings, addSystemMessage } = require('../services/complaintService');
const { notifyOverdue } = require('../services/complaintNotify');

const runComplaintSla = async () => {
  try {
    const overdue = await db.query(
      `UPDATE complaints SET overdue_notified_at = NOW()
       WHERE status IN ('OPEN','IN_REVIEW','ESCALATED') AND sla_due_at < NOW() AND overdue_notified_at IS NULL
       RETURNING complaint_id`
    );
    for (const { complaint_id } of overdue.rows) {
      await addSystemMessage(db, complaint_id, 'Reply deadline passed — owner and super-admins notified');
      await notifyOverdue(complaint_id);
    }

    const { complaint_auto_close_days: days } = await getComplaintSettings();
    const closed = await db.query(
      `UPDATE complaints SET status = 'CLOSED', closed_at = NOW(), updated_at = NOW()
       WHERE status IN ('RESOLVED','REJECTED') AND resolved_at < NOW() - ($1 || ' days')::interval
       RETURNING complaint_id`,
      [String(days)]
    );
    for (const { complaint_id } of closed.rows) {
      await addSystemMessage(db, complaint_id, `Closed automatically after ${days} days`, 'Complaint closed');
    }
    if (overdue.rows.length || closed.rows.length) {
      console.log(`[complaintSla] overdue flagged: ${overdue.rows.length}, auto-closed: ${closed.rows.length}`);
    }
  } catch (err) {
    console.error('[complaintSla] failed:', err.message);
  }
};

function startComplaintSla() {
  cron.schedule('15 * * * *', runComplaintSla);
}

module.exports = startComplaintSla;
module.exports.runComplaintSla = runComplaintSla;
