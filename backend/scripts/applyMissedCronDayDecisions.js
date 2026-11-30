// scripts/applyMissedCronDayDecisions.js
//
// One-off: applies the office's per-day decisions (sheet "LIVE_IN Missed Staff Days",
// filled 2026-11-30) for the 40 LIVE_IN staff days the nightly run missed because the
// assignment was created after that day's 05:29 run.
//
// Per day:  pay   → staff attendance row created and decided PAID (staff daily rate) or SKIPPED
//           bill  → whole-day client invoice INVOICED (booking client rate, wallet draw) or SKIPPED
// Uses the same helpers the app uses (applyBackdatedSwapPay / applyInvoiceDecision).
// A staff day or client day that is already decided is left alone and reported.
//
//   node scripts/applyMissedCronDayDecisions.js           (DRY RUN — everything rolled back)
//   node scripts/applyMissedCronDayDecisions.js --apply   (commits)

const db = require('../config/db');
const { applyBackdatedSwapPay } = require('../controllers/dailyAttendanceController')._internal;
const { applyInvoiceDecision } = require('../controllers/bookingController')._internal;

const APPLY = process.argv.includes('--apply');
const WHO = 'Admin (missed nightly-run day — office decision 2026-11-30)';
const WHY = 'Missed by the nightly run (assignment created after the run); office decision sheet 2026-11-30';

// [booking, date, staff, pay, bill] — straight from the sheet. BK-00384 is left out on
// purpose: its start date is known to be wrong on prod and must be fixed first.
const DECISIONS = [
  ['BK-00042', '2026-11-02', 'EMP-1302', true, true],
  ['BK-00082', '2026-11-11', 'EMP-2181', true, true],
  ['BK-00155', '2026-11-11', 'EMP-1045', true, true],
  ['BK-00214', '2026-11-09', 'EMP-1988', true, true],
  ['BK-00214', '2026-11-10', 'EMP-1988', true, true],
  ['BK-00214', '2026-11-11', 'EMP-1988', true, true],
  ['BK-00219', '2026-11-14', 'EMP-1037', true, true],
  ['BK-00219', '2026-11-15', 'EMP-1037', true, true],
  ['BK-00219', '2026-11-16', 'EMP-1037', true, true],
  ['BK-00226', '2026-11-02', 'EMP-1917', true, true],
  ['BK-00245', '2026-11-02', 'EMP-1175', true, true],
  ['BK-00245', '2026-11-03', 'EMP-1175', true, true],
  ['BK-00245', '2026-11-04', 'EMP-1175', true, true],
  ['BK-00249', '2026-11-02', 'EMP-1797', true, true],
  ['BK-00249', '2026-11-03', 'EMP-1797', true, true],
  ['BK-00260', '2026-11-03', 'EMP-1395', true, true],
  ['BK-00260', '2026-11-04', 'EMP-1395', true, true],
  ['BK-00261', '2026-11-06', 'EMP-1409', true, true],
  ['BK-00264', '2026-11-06', 'EMP-2822', true, true],
  ['BK-00265', '2026-11-06', 'EMP-1395', true, true],
  ['BK-00267', '2026-11-06', 'EMP-2752', true, true],
  ['BK-00273', '2026-11-07', 'EMP-2768', true, true],
  ['BK-00275', '2026-11-07', 'EMP-2823', false, false],
  ['BK-00287', '2026-11-09', 'EMP-2612', false, true],
  ['BK-00298', '2026-11-13', 'EMP-2845', true, true],
  ['BK-00302', '2026-11-13', 'EMP-2851', false, false],
  ['BK-00306', '2026-11-13', 'EMP-2854', true, true],
  ['BK-00314', '2026-11-16', 'EMP-2690', true, true],
  ['BK-00315', '2026-11-16', 'EMP-1624', true, true],
  ['BK-00317', '2026-11-16', 'EMP-2481', true, true],
  ['BK-00331', '2026-11-18', 'EMP-2732', true, true],
  ['BK-00334', '2026-11-18', 'EMP-2811', true, true],
  ['BK-00341', '2026-11-19', 'EMP-2414', true, true],
  ['BK-00345', '2026-11-20', 'EMP-2732', true, true],
  ['BK-00358', '2026-11-22', 'EMP-2811', true, true],
  ['BK-00359', '2026-11-21', 'EMP-2736', true, true],
  ['BK-00359', '2026-11-22', 'EMP-2736', true, true],
  ['BK-00374', '2026-11-25', 'EMP-2772', false, true],
  ['BK-00380', '2026-11-27', 'EMP-1216', false, true],
];

(async () => {
  const c = await db.pool.connect();
  const q = async (sql, p) => (await c.query(sql, p)).rows;
  const out = [];
  let staffPaid = 0, clientBilled = 0, problems = 0;

  try {
    await c.query('BEGIN');
    for (const [code, date, emp, pay, bill] of DECISIONS) {
      const line = { booking: code, date, staff: emp, decision: `${pay ? 'pay' : 'no pay'} / ${bill ? 'bill' : 'no bill'}` };
      out.push(line);

      const asg = await q(
        `SELECT bsa.assignment_id, bsa.booking_id, bsa.daily_rate
         FROM booking_staff_assignments bsa
         JOIN bookings b ON b.booking_id = bsa.booking_id
         JOIN staff_profiles sp ON sp.staff_profile_id = bsa.staff_profile_id
         WHERE b.booking_code = $1 AND sp.staff_code = $3
           AND bsa.status::text <> 'CANCELLED'
           AND bsa.service_start_date <= $2::date
           AND (bsa.service_end_date IS NULL OR bsa.service_end_date >= $2::date)
         ORDER BY bsa.assigned_on DESC`,
        [code, date, emp]
      );
      if (asg.length !== 1) { line.error = `${asg.length} assignments match`; problems++; continue; }
      const { assignment_id, booking_id } = asg[0];

      // ── Staff ──
      await c.query('SAVEPOINT s');
      try {
        const r = await applyBackdatedSwapPay(c, {
          booking_id, outgoing_staff_id: null, new_assignment_id: assignment_id,
          swap_date: date, business_date: date,
          newStaffDays: [{ service_date: date, pay }],
          reason: WHY, deciderUserId: null, deciderName: WHO,
          label: 'Missed nightly-run day',
        });
        const s = r.new_staff[0] || {};
        if (s.skipped) line.staff_result = `left alone (${s.skipped})`;
        else {
          const row = (await q(
            `SELECT salary_status, salary_amount FROM staff_daily_attendance
             WHERE assignment_id = $1 AND service_date = $2 AND shift_slot_id IS NULL AND reschedule_id IS NULL`,
            [assignment_id, date]
          ))[0];
          line.staff_result = `${row.salary_status} ${row.salary_amount ?? ''}`.trim();
          if (row.salary_status === 'PAID') staffPaid += Number(row.salary_amount || 0);
        }
        await c.query('RELEASE SAVEPOINT s');
      } catch (e) {
        await c.query('ROLLBACK TO SAVEPOINT s');
        line.staff_result = `ERROR ${e.message}`; problems++;
      }

      // ── Client ──
      const decided = await q(
        `SELECT status, amount, assignment_id FROM booking_daily_invoices
         WHERE booking_id = $1 AND service_date = $2 AND shift_slot_id IS NULL AND reschedule_id IS NULL
           AND (status = 'INVOICED' OR (assignment_id IS NULL AND status <> 'PENDING'))`,
        [booking_id, date]
      );
      if (decided.length > 0) {
        line.client_result = `left alone (already ${decided.map(d => `${d.status} ${d.amount ?? ''}${d.assignment_id ? ' per-staff' : ''}`.trim()).join(', ')})`;
        continue;
      }
      await c.query('SAVEPOINT i');
      try {
        const { finalAmount } = await applyInvoiceDecision(c, {
          booking_id, service_date: date, approve: bill, deciderUserId: null, deciderName: WHO,
        });
        line.client_result = bill ? `INVOICED ${finalAmount}` : 'SKIPPED';
        if (bill) clientBilled += Number(finalAmount || 0);
        await c.query('RELEASE SAVEPOINT i');
      } catch (e) {
        await c.query('ROLLBACK TO SAVEPOINT i');
        line.client_result = `ERROR ${e.message}`; problems++;
      }
    }

    console.table(out);
    console.log(`Staff paid: Rs ${staffPaid}   Client invoiced: Rs ${clientBilled}   Problems: ${problems}`);
    if (APPLY) { await c.query('COMMIT'); console.log('COMMITTED'); }
    else { await c.query('ROLLBACK'); console.log('DRY RUN — rolled back. Re-run with --apply to write.'); }
  } catch (e) {
    await c.query('ROLLBACK');
    console.error('FAILED, rolled back:', e);
    process.exitCode = 1;
  } finally {
    c.release();
    await db.pool.end();
  }
})();
