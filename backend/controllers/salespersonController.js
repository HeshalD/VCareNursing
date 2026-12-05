const db = require('../config/db');
const { bookingSettledSql } = require('../services/clientFinancials');
const { REG_FEE_DATES, registrationTotalsSql, getRegistrationTotals } = require('../services/regFeeDates');
const { logActivity } = require('../utils/activityLogger');
const {
  SalespersonError,
  creditSalespersonForBooking,
  switchBookingSalesperson,
  getBookingSalesperson,
} = require('../services/salespersonService');
const {
  ClientSalespersonError,
  creditSalespersonForRegistration,
  switchClientSalesperson,
  getClientSalesperson,
} = require('../services/clientSalespersonService');

function extractActorRole(role) {
  const raw = Array.isArray(role) ? role[0] : role;
  return typeof raw === 'string' ? raw.replace(/\{|\}/g, '').split(',')[0].trim() : String(raw);
}

// Map service-layer error codes to HTTP statuses.
const ERROR_STATUS = {
  INVALID_ID: 400,
  SALESPERSON_NOT_FOUND: 404,
  BOOKING_NOT_FOUND: 404,
  CLIENT_NOT_FOUND: 404,
  NO_CURRENT: 400,
  SAME_SALESPERSON: 400,
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

// Optional ?from=&to= (YYYY-MM-DD) on the credited date (Sri Lanka calendar day): assigned_at for
// bookings, the reg fee date (already a date) for registrations.
// Returns null when neither is given, so callers keep their unfiltered behaviour.
function periodFilter(query, column, params) {
  const clauses = [];
  for (const [key, op] of [['from', '>='], ['to', '<=']]) {
    const value = query[key];
    if (!value) continue;
    if (!DATE_RE.test(value) || Number.isNaN(Date.parse(value))) return { error: `Invalid ${key} date` };
    params.push(value);
    const day = column.endsWith('reg_fee_date') ? column : `(${column} AT TIME ZONE 'Asia/Colombo')::date`;
    clauses.push(`${day} ${op} $${params.length}::date`);
  }
  return clauses.length ? { sql: clauses.join(' AND ') } : null;
}

// Booking amount shown on the salesperson pages: what has been paid towards the booking to date, from
// the ledger (direct payments + wallet money applied to it). Excludes the reg fee, staff salary rows,
// waivers and adjustments, and takes off payments handed back by a revoked day. Money still sitting
// unused in the wallet is not counted. The stored credited_amount snapshot is left untouched.
const NOT_A_PAYMENT = `('STAFF_SALARY', 'WALLET_REFUND', 'SETTLEMENT_FORFEITURE', 'WALLET_ADJUSTMENT', 'REGISTRATION_FEE')`;
const paidToDateSql = (bookingId) => `(
  SELECT GREATEST(
           COALESCE(SUM(t.amount) FILTER (WHERE COALESCE(t.category::text, '') NOT IN ${NOT_A_PAYMENT}), 0)
           - COALESCE(SUM(t.amount) FILTER (WHERE t.category::text = 'WALLET_REFUND' AND NOT ${bookingSettledSql('t')}), 0),
           0)
    FROM transactions t
   WHERE t.booking_id = ${bookingId} AND t.transaction_type = 'CREDIT')`;

/**
 * GET /api/salespersons
 * List sales-eligible internal staff with their permanent sales aggregates.
 * Salespersons are internal_staff whose role contains "sales" (case-insensitive).
 * Pass ?all=true to return every internal_staff member instead.
 * With ?from= / ?to= the booking fields are summed from credited (origin) assignment rows in that period
 * instead of the stored lifetime counters. Registration fields always count paid clients only, by reg fee date.
 */
exports.listSalespersons = async (req, res) => {
  try {
    const includeAll = String(req.query.all || '').toLowerCase() === 'true';
    const where = includeAll ? '' : `WHERE EXISTS (SELECT 1 FROM internal_staff_roles isr WHERE isr.staff_id = internal_staff.id AND isr.role ILIKE '%sales%')`;
    const params = [];
    const bookingPeriod = periodFilter(req.query, 'a.assigned_at', params);
    if (bookingPeriod?.error) return res.status(400).json({ status: 'error', message: bookingPeriod.error });

    let columns = 'total_sales_amount, bookings_brought_count';
    let joins = '';
    if (bookingPeriod) {
      columns = 'COALESCE(bt.amount, 0) AS total_sales_amount, COALESCE(bt.total, 0) AS bookings_brought_count';
      joins = `LEFT JOIN (SELECT a.salesperson_id, SUM(${paidToDateSql('a.booking_id')}) AS amount, COUNT(*) AS total
         FROM booking_salesperson_assignments a WHERE a.is_origin AND ${bookingPeriod.sql} GROUP BY a.salesperson_id
       ) bt ON bt.salesperson_id = internal_staff.id`;
    }
    // periodFilter pushed from then to (dates already validated); the registration filter reuses them.
    const regPeriod = ['from', 'to'].filter((k) => req.query[k])
      .map((k, i) => `rf.reg_fee_date ${k === 'from' ? '>=' : '<='} $${i + 1}::date`).join(' AND ');
    columns += ', COALESCE(rt.amount, 0) AS registrations_total_amount, COALESCE(rt.total, 0) AS registrations_brought_count';
    joins += ` LEFT JOIN (${registrationTotalsSql(regPeriod)}) rt ON rt.salesperson_id = internal_staff.id`;

    const result = await db.query(
      `SELECT internal_staff.id, full_name, role, email, phone, status,
              ${columns}
       FROM internal_staff
       ${joins}
       ${where}
       ORDER BY bookings_brought_count DESC, full_name ASC`,
      params
    );
    res.json({
      status: 'success',
      count: result.rows.length,
      data: result.rows.map((r) => ({
        ...r,
        total_sales_amount: parseFloat(r.total_sales_amount || 0),
        bookings_brought_count: parseInt(r.bookings_brought_count || 0, 10),
        registrations_total_amount: parseFloat(r.registrations_total_amount || 0),
        registrations_brought_count: parseInt(r.registrations_brought_count || 0, 10),
      })),
    });
  } catch (err) {
    console.error('listSalespersons error:', err);
    res.status(500).json({ status: 'error', message: 'Failed to list salespersons' });
  }
};

/**
 * GET /api/salespersons/:salesperson_id/bookings
 * Audit view: every booking-salesperson assignment row for one salesperson,
 * plus their current aggregate totals.
 */
exports.getSalespersonBookings = async (req, res) => {
  const { salesperson_id } = req.params;
  if (!UUID_RE.test(salesperson_id)) {
    return res.status(400).json({ status: 'error', message: 'Invalid salesperson ID format' });
  }
  const params = [salesperson_id];
  const period = periodFilter(req.query, 'bsa.assigned_at', params);
  if (period?.error) return res.status(400).json({ status: 'error', message: period.error });
  try {
    const staffRes = await db.query(
      `SELECT id, full_name, role, email, phone, status, joined_date,
              total_sales_amount, bookings_brought_count,
              registrations_total_amount, registrations_brought_count
       FROM internal_staff WHERE id = $1`,
      [salesperson_id]
    );
    if (staffRes.rows.length === 0) {
      return res.status(404).json({ status: 'error', message: 'Salesperson not found' });
    }

    const rowsRes = await db.query(
      `SELECT bsa.id, bsa.booking_id, b.booking_code, b.status AS booking_status,
              b.service_type, b.start_date, b.amount_paid, b.client_id, b.patient_id,
              NULLIF(CONCAT_WS(' ', NULLIF(cp.honorific, ''), cp.full_name), '') AS client_name,
              COALESCE(NULLIF(CONCAT_WS(' ', NULLIF(pp.honorific, ''), pp.full_name), ''), sr.patient_name) AS patient_name,
              CASE WHEN bsa.is_origin THEN ${paidToDateSql('bsa.booking_id')} ELSE 0 END AS credited_amount,
              bsa.is_current, bsa.is_origin, bsa.action,
              bsa.switch_reason, bsa.assigned_at
       FROM booking_salesperson_assignments bsa
       JOIN bookings b ON bsa.booking_id = b.booking_id
       LEFT JOIN client_profiles cp ON b.client_id = cp.client_profile_id
       LEFT JOIN service_requests sr ON b.request_id = sr.request_id
       LEFT JOIN patient_profiles pp ON b.patient_id = pp.patient_id
       WHERE bsa.salesperson_id = $1 ${period ? `AND ${period.sql}` : ''}
       ORDER BY bsa.assigned_at DESC`,
      params
    );

    const staff = staffRes.rows[0];
    res.json({
      status: 'success',
      data: {
        salesperson: {
          id: staff.id,
          full_name: staff.full_name,
          role: staff.role,
          email: staff.email,
          phone: staff.phone,
          status: staff.status,
          joined_date: staff.joined_date,
          total_sales_amount: parseFloat(staff.total_sales_amount || 0),
          bookings_brought_count: parseInt(staff.bookings_brought_count || 0, 10),
          ...(await getRegistrationTotals(db, salesperson_id)),
        },
        assignments: rowsRes.rows.map((r) => ({
          ...r,
          credited_amount: parseFloat(r.credited_amount || 0),
          amount_paid: parseFloat(r.amount_paid || 0),
        })),
      },
    });
  } catch (err) {
    console.error('getSalespersonBookings error:', err);
    res.status(500).json({ status: 'error', message: 'Failed to fetch salesperson bookings' });
  }
};

/**
 * GET /api/salespersons/booking/:booking_id
 * Current + origin salesperson and full history for one booking.
 */
exports.getBookingSalespersonHandler = async (req, res) => {
  const { booking_id } = req.params;
  try {
    const data = await getBookingSalesperson(db, booking_id);
    res.json({
      status: 'success',
      data: {
        current: data.current,
        origin: data.origin,
        history: data.history.map((r) => ({ ...r, credited_amount: parseFloat(r.credited_amount || 0) })),
      },
    });
  } catch (err) {
    if (err instanceof SalespersonError) {
      return res.status(ERROR_STATUS[err.code] || 400).json({ status: 'error', message: err.message });
    }
    console.error('getBookingSalespersonHandler error:', err);
    res.status(500).json({ status: 'error', message: 'Failed to fetch booking salesperson' });
  }
};

/**
 * POST /api/salespersons/booking/:booking_id/credit
 * Credit the booking's paid amount to a salesperson (initial assignment).
 * @body { salesperson_id }
 */
exports.creditHandler = async (req, res) => {
  const { booking_id } = req.params;
  const { salesperson_id } = req.body;
  const assigned_by = req.user?.user_id;

  const client = await db.pool.connect();
  try {
    await client.query('BEGIN');
    const result = await creditSalespersonForBooking(client, { booking_id, salesperson_id, assigned_by });
    await client.query('COMMIT');

    if (!result.credited && result.alreadyCredited) {
      return res.status(409).json({
        status: 'error',
        message: 'This booking already has a credited (origin) salesperson. Use switch to change the current one.',
      });
    }

    if (!result.credited) {
      return res.status(200).json({ status: 'success', message: 'No salesperson to credit', data: null });
    }

    // Fire-and-forget audit log.
    logActivity({
      actorUserId: assigned_by,
      actorRole: extractActorRole(req.user?.role),
      actionType: 'SALESPERSON_CREDITED',
      entityType: 'booking',
      entityId: String(booking_id),
      details: { booking_id, salesperson_id: result.assignment.salesperson_id, credited_amount: result.credited_amount },
    }).catch((e) => console.error('[Salesperson] activity log error:', e.message));

    res.status(201).json({
      status: 'success',
      message: `${result.salesperson_name} credited with ${result.credited_amount}`,
      data: result.assignment,
    });
  } catch (err) {
    await client.query('ROLLBACK');
    if (err instanceof SalespersonError) {
      return res.status(ERROR_STATUS[err.code] || 400).json({ status: 'error', message: err.message });
    }
    console.error('creditHandler error:', err);
    res.status(500).json({ status: 'error', message: 'Failed to credit salesperson' });
  } finally {
    client.release();
  }
};

/**
 * PUT /api/salespersons/booking/:booking_id/switch
 * Switch the currently assigned salesperson (pointer only — amount & count stay).
 * @body { salesperson_id, switch_reason (optional) }
 */
exports.switchHandler = async (req, res) => {
  const { booking_id } = req.params;
  const { salesperson_id, switch_reason } = req.body;
  const assigned_by = req.user?.user_id;

  const client = await db.pool.connect();
  try {
    await client.query('BEGIN');
    const result = await switchBookingSalesperson(client, {
      booking_id,
      new_salesperson_id: salesperson_id,
      assigned_by,
      switch_reason,
    });
    await client.query('COMMIT');

    logActivity({
      actorUserId: assigned_by,
      actorRole: extractActorRole(req.user?.role),
      actionType: 'SALESPERSON_SWITCHED',
      entityType: 'booking',
      entityId: String(booking_id),
      details: { booking_id, from: result.from, to: result.to, switch_reason: switch_reason || null },
    }).catch((e) => console.error('[Salesperson] activity log error:', e.message));

    res.json({
      status: 'success',
      message: `Current salesperson switched to ${result.salesperson_name}`,
      data: result.assignment,
    });
  } catch (err) {
    await client.query('ROLLBACK');
    if (err instanceof SalespersonError) {
      return res.status(ERROR_STATUS[err.code] || 400).json({ status: 'error', message: err.message });
    }
    console.error('switchHandler error:', err);
    res.status(500).json({ status: 'error', message: 'Failed to switch salesperson' });
  } finally {
    client.release();
  }
};

// =========================================================
// CLIENT REGISTRATION SALESPERSON CREDITING
// Separate metric from the booking-based one above: "sales" here means the
// count of client registrations (reg fee payments) a salesperson brought in.
// =========================================================

/**
 * GET /api/salespersons/:salesperson_id/clients
 * Audit view: every client-salesperson assignment row for one salesperson,
 * plus their current registration aggregates.
 */
exports.getSalespersonClients = async (req, res) => {
  const { salesperson_id } = req.params;
  if (!UUID_RE.test(salesperson_id)) {
    return res.status(400).json({ status: 'error', message: 'Invalid salesperson ID format' });
  }
  const params = [salesperson_id];
  const period = periodFilter(req.query, 'rf.reg_fee_date', params);
  if (period?.error) return res.status(400).json({ status: 'error', message: period.error });
  try {
    const staffRes = await db.query(
      `SELECT id, full_name, role, email, phone, status, joined_date,
              registrations_total_amount, registrations_brought_count
       FROM internal_staff WHERE id = $1`,
      [salesperson_id]
    );
    if (staffRes.rows.length === 0) {
      return res.status(404).json({ status: 'error', message: 'Salesperson not found' });
    }

    const rowsRes = await db.query(
      `SELECT csa.id, csa.client_id, NULLIF(CONCAT_WS(' ', NULLIF(cp.honorific, ''), cp.full_name), '') AS client_name, u.mobile_number,
              cp.reg_fee_status, cp.reg_fee_paid_at, cp.reg_fee_expires_at,
              csa.credited_amount, csa.is_current, csa.is_origin, csa.action,
              csa.switch_reason, csa.assigned_at, rf.reg_fee_date::text AS reg_fee_date
       FROM client_salesperson_assignments csa
       JOIN client_profiles cp ON csa.client_id = cp.client_profile_id
       JOIN ${REG_FEE_DATES} rf ON rf.client_id = csa.client_id
       LEFT JOIN users u ON cp.user_id = u.user_id
       WHERE csa.salesperson_id = $1 ${period ? `AND ${period.sql}` : ''}
       ORDER BY csa.assigned_at DESC`,
      params
    );

    const staff = staffRes.rows[0];
    res.json({
      status: 'success',
      data: {
        salesperson: {
          id: staff.id,
          full_name: staff.full_name,
          role: staff.role,
          email: staff.email,
          phone: staff.phone,
          status: staff.status,
          joined_date: staff.joined_date,
          ...(await getRegistrationTotals(db, salesperson_id)),
        },
        assignments: rowsRes.rows.map((r) => ({ ...r, credited_amount: parseFloat(r.credited_amount || 0) })),
      },
    });
  } catch (err) {
    console.error('getSalespersonClients error:', err);
    res.status(500).json({ status: 'error', message: 'Failed to fetch salesperson clients' });
  }
};

/**
 * GET /api/salespersons/client/:client_id
 * Current + origin salesperson and full history for one client.
 */
exports.getClientSalespersonHandler = async (req, res) => {
  const { client_id } = req.params;
  try {
    const data = await getClientSalesperson(db, client_id);
    res.json({
      status: 'success',
      data: {
        current: data.current,
        origin: data.origin,
        history: data.history.map((r) => ({ ...r, credited_amount: parseFloat(r.credited_amount || 0) })),
      },
    });
  } catch (err) {
    if (err instanceof ClientSalespersonError) {
      return res.status(ERROR_STATUS[err.code] || 400).json({ status: 'error', message: err.message });
    }
    console.error('getClientSalespersonHandler error:', err);
    res.status(500).json({ status: 'error', message: 'Failed to fetch client salesperson' });
  }
};

/**
 * POST /api/salespersons/client/:client_id/credit
 * Credit the client's registration fee to a salesperson (initial assignment).
 * @body { salesperson_id }
 */
exports.creditClientHandler = async (req, res) => {
  const { client_id } = req.params;
  const { salesperson_id } = req.body;
  const assigned_by = req.user?.user_id;

  const client = await db.pool.connect();
  try {
    await client.query('BEGIN');
    const result = await creditSalespersonForRegistration(client, { client_id, salesperson_id, assigned_by });
    await client.query('COMMIT');

    if (!result.credited && result.alreadyCredited) {
      return res.status(409).json({
        status: 'error',
        message: 'This client already has a credited (origin) salesperson. Use switch to change the current one.',
      });
    }

    logActivity({
      actorUserId: assigned_by,
      actorRole: extractActorRole(req.user?.role),
      actionType: 'CLIENT_SALESPERSON_CREDITED',
      entityType: 'client',
      entityId: String(client_id),
      details: { client_id, salesperson_id, credited_amount: result.credited_amount },
    }).catch((e) => console.error('[Salesperson] activity log error:', e.message));

    res.status(201).json({
      status: 'success',
      message: `${result.salesperson_name} credited with this registration`,
      data: result.assignment,
    });
  } catch (err) {
    await client.query('ROLLBACK');
    if (err instanceof ClientSalespersonError) {
      return res.status(ERROR_STATUS[err.code] || 400).json({ status: 'error', message: err.message });
    }
    console.error('creditClientHandler error:', err);
    res.status(500).json({ status: 'error', message: 'Failed to credit salesperson' });
  } finally {
    client.release();
  }
};

/**
 * PUT /api/salespersons/client/:client_id/switch
 * Switch the salesperson currently managing a client (pointer only — credit stays put).
 * @body { salesperson_id, switch_reason (optional) }
 */
exports.switchClientHandler = async (req, res) => {
  const { client_id } = req.params;
  const { salesperson_id, switch_reason } = req.body;
  const assigned_by = req.user?.user_id;

  const client = await db.pool.connect();
  try {
    await client.query('BEGIN');
    const result = await switchClientSalesperson(client, {
      client_id,
      new_salesperson_id: salesperson_id,
      assigned_by,
      switch_reason,
    });
    await client.query('COMMIT');

    logActivity({
      actorUserId: assigned_by,
      actorRole: extractActorRole(req.user?.role),
      actionType: 'CLIENT_SALESPERSON_SWITCHED',
      entityType: 'client',
      entityId: String(client_id),
      details: { client_id, from: result.from, to: result.to, switch_reason: switch_reason || null },
    }).catch((e) => console.error('[Salesperson] activity log error:', e.message));

    res.json({
      status: 'success',
      message: `Client is now managed by ${result.salesperson_name}`,
      data: result.assignment,
    });
  } catch (err) {
    await client.query('ROLLBACK');
    if (err instanceof ClientSalespersonError) {
      return res.status(ERROR_STATUS[err.code] || 400).json({ status: 'error', message: err.message });
    }
    console.error('switchClientHandler error:', err);
    res.status(500).json({ status: 'error', message: 'Failed to switch salesperson' });
  } finally {
    client.release();
  }
};
