// Read-only check: the set-based overdue SQL used by the Statements page must give the same
// figures as the per-row functions the client page and booking page use.
//   node scripts/checkClientOverdueSql.js
const db = require('../config/db');
const { getClientFinancialTotals, clientOverdueTableSql, bookingOverdueTableSql } = require('../services/clientFinancials');
const { getBookingFinancialTotals } = require('../services/bookingSettlement');

(async () => {
  const t0 = Date.now();
  const clients = (await db.query(`SELECT client_id, overdue FROM ${clientOverdueTableSql()} x`)).rows;
  const bookings = (await db.query(`SELECT booking_id, overdue FROM ${bookingOverdueTableSql()} x`)).rows;
  console.log(`bulk SQL: ${clients.length} clients + ${bookings.length} bookings in ${Date.now() - t0} ms`);

  let i = 0; const bad = [];
  const work = async () => {
    while (i < clients.length) {
      const c = clients[i++];
      const { balanceDue } = await getClientFinancialTotals(c.client_id);
      if (Math.abs(balanceDue - parseFloat(c.overdue)) > 0.01) bad.push({ client_id: c.client_id, sql: c.overdue, js: balanceDue });
    }
  };
  await Promise.all(Array.from({ length: 10 }, work));
  console.log(`clients mismatched: ${bad.length}`, bad.slice(0, 10));

  const badB = [];
  for (const b of bookings) {
    const { total_paid, total_invoiced } = await getBookingFinancialTotals(db, b.booking_id);
    const js = total_paid > total_invoiced ? 0 : total_invoiced - total_paid;
    if (Math.abs(js - parseFloat(b.overdue)) > 0.01) badB.push({ booking_id: b.booking_id, sql: b.overdue, js });
  }
  console.log(`bookings mismatched: ${badB.length}`, badB.slice(0, 10));
  process.exit(bad.length || badB.length ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
