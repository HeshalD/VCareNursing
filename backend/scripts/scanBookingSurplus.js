// Read-only scan: bookings that hold more money than they were ever charged (stranded surplus),
// e.g. a day cancelled "unpaid" while the booking's cash had in fact covered it (CL-03372).
//   node scripts/scanBookingSurplus.js
// Prints, per booking: status, surplus (services/bookingSurplus.getBookingSurplus), the wallet
// earmark (legit prepayment for an open booking) and the client's overdue elsewhere.
// Changes nothing (everything runs in a transaction that is rolled back).
const db = require('../config/db');
const { getBookingSurplus } = require('../services/bookingSurplus');

(async () => {
  const client = await db.pool.connect();
  try {
    await client.query('BEGIN READ ONLY');
    const rows = (await client.query(
      `SELECT b.booking_id, b.booking_code, b.status, b.wallet_earmarked, cp.client_code, cp.wallet_balance,
              (SELECT COUNT(*) FROM booking_daily_invoices d
                WHERE d.booking_id = b.booking_id AND d.status = 'REVOKED' AND d.settlement_action = 'NO_CHARGE') AS nocharge_days
       FROM bookings b JOIN client_profiles cp ON cp.client_profile_id = b.client_id
       WHERE EXISTS (SELECT 1 FROM transactions t WHERE t.booking_id = b.booking_id)
       ORDER BY b.booking_code`
    )).rows;
    const out = [];
    for (const r of rows) {
      const surplus = await getBookingSurplus(client, r.booking_id);
      if (surplus > 0.005) out.push({ ...r, surplus });
    }
    await client.query('ROLLBACK');
    const open = out.filter((o) => !['COMPLETED', 'TERMINATED', 'CANCELLED'].includes(o.status));
    const closed = out.filter((o) => ['COMPLETED', 'TERMINATED', 'CANCELLED'].includes(o.status));
    const show = (list) => list.forEach((o) => console.log(
      `${o.client_code}\t${o.booking_code}\t${o.status}\tsurplus ${o.surplus}\tearmark ${o.wallet_earmarked}\tNO_CHARGE days ${o.nocharge_days}`));
    console.log(`bookings scanned: ${rows.length}`);
    console.log(`\nCLOSED bookings still holding surplus (should have been released to the wallet): ${closed.length}`);
    show(closed);
    console.log(`\nOPEN bookings with surplus above their wallet earmark (stranded, not prepayment): `
      + `${open.filter((o) => o.surplus > parseFloat(o.wallet_earmarked || 0) + 0.005).length}`);
    show(open.filter((o) => o.surplus > parseFloat(o.wallet_earmarked || 0) + 0.005));
    console.log(`\nOPEN bookings whose surplus is covered by the earmark (normal prepayment): ${open.length - open.filter((o) => o.surplus > parseFloat(o.wallet_earmarked || 0) + 0.005).length}`);
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    console.error(e);
    process.exitCode = 1;
  } finally {
    client.release();
    await db.pool.end();
  }
})();
