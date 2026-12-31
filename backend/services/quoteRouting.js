// services/quoteRouting.js
// Decides what a quotation raised on a service request is really for, from the state of the bookings
// that request already has. Staff are never asked: they used to quote on an old request and the
// system then billed the products to whatever booking that request had last.
//
//   REQUEST      no booking yet, or one that has not started → an ordinary quotation. Its products are
//                billed on the booking it becomes, or when the client pays for it.
//   BOOKING      a booking is running → a booking quotation on that booking (services/bookingQuotes.js).
//   NEW_REQUEST  the care has finished → a fresh copy of the request, so the new care gets its own
//                booking. An unused copy made earlier is used again instead of making another.

const RUNNING = ['SCHEDULED', 'ACTIVE', 'PAUSED', 'OVERDUE'];
const FINISHED = ['COMPLETED', 'TERMINATED'];

async function routeRequestQuotation(executor, requestId) {
  let current = requestId;
  // Follow the chain of continuations (request → its copy → that copy's copy).
  for (let hops = 0; hops < 50; hops += 1) {
    const bookings = (await executor.query(
      `SELECT b.booking_id, b.booking_code, b.status::text AS status, b.service_model::text AS service_model,
              NULLIF(CONCAT_WS(' ', NULLIF(p.honorific, ''), p.full_name), '') AS patient_name
       FROM bookings b LEFT JOIN patient_profiles p ON p.patient_id = b.patient_id
       WHERE b.request_id = $1 ORDER BY b.created_at DESC`,
      [current]
    )).rows;

    const running = bookings.find((b) => RUNNING.includes(b.status));
    if (running) return { kind: 'BOOKING', request_id: current, ...running };

    const finished = bookings.find((b) => FINISHED.includes(b.status));
    if (!finished) return { kind: 'REQUEST', request_id: current, continued: current !== requestId };

    const next = (await executor.query(
      `SELECT request_id FROM service_requests
       WHERE continued_from_request_id = $1 AND COALESCE(status, '') NOT IN ('REJECTED', 'CANCELLED')
       ORDER BY created_at DESC LIMIT 1`,
      [current]
    )).rows[0];
    if (!next) return { kind: 'NEW_REQUEST', request_id: current, ...finished };
    current = next.request_id;
  }
  throw new Error('Service request continuation chain is too long');
}

// Copies the client, patient and service details of a finished request onto a new one. It starts
// today; the date can be changed on the request before it is booked.
async function continueRequest(executor, requestId) {
  return (await executor.query(
    `INSERT INTO service_requests (
       client_id, payer_name, payer_mobile, payer_email, payer_gender, client_type, company_name, honorific,
       patient_id, patient_name, patient_honorific, patient_age, gender, patient_condition, relationship_to_client,
       emergency_contact_name, emergency_contact_number, service_type, service_model, location_address,
       gps_coordinates, city_id, preferred_gender, coordinator_staff_id, entered_via, status, start_date,
       continued_from_request_id)
     SELECT COALESCE(sr.client_id, b.client_id), sr.payer_name, sr.payer_mobile, sr.payer_email, sr.payer_gender, sr.client_type, sr.company_name, sr.honorific,
       COALESCE(sr.patient_id, b.patient_id), sr.patient_name, sr.patient_honorific, sr.patient_age, sr.gender, sr.patient_condition, sr.relationship_to_client,
       sr.emergency_contact_name, sr.emergency_contact_number, sr.service_type, COALESCE(b.service_model, sr.service_model), sr.location_address,
       sr.gps_coordinates, sr.city_id, sr.preferred_gender, sr.coordinator_staff_id, 'PROXY', 'PENDING', (NOW() AT TIME ZONE 'Asia/Colombo')::date,
       sr.request_id
     FROM service_requests sr
     LEFT JOIN LATERAL (SELECT client_id, patient_id, service_model FROM bookings
                        WHERE request_id = sr.request_id ORDER BY created_at DESC LIMIT 1) b ON true
     WHERE sr.request_id = $1
     RETURNING request_id, service_request_code`,
    [requestId]
  )).rows[0];
}

// A quotation with no booking of its own belongs to its request's booking only when that is certain:
// the request has a single live booking and no other quotation claims it.
const soleBookingSql = (q) => `(SELECT sb.booking_id FROM bookings sb
  WHERE sb.request_id = ${q}.request_id AND ${q}.booking_id IS NULL AND sb.status::text <> 'CANCELLED'
    AND NOT EXISTS (SELECT 1 FROM bookings ob WHERE ob.request_id = sb.request_id AND ob.booking_id <> sb.booking_id AND ob.status::text <> 'CANCELLED')
    AND NOT EXISTS (SELECT 1 FROM quotations oq WHERE oq.booking_id = sb.booking_id AND oq.quote_type = 'SERVICE' AND oq.quote_id <> ${q}.quote_id))`;

async function bookingOfQuote(executor, quoteId) {
  const r = await executor.query(
    `SELECT COALESCE(q.booking_id, ${soleBookingSql('q')}) AS booking_id FROM quotations q WHERE q.quote_id = $1`, [quoteId]);
  return r.rows[0]?.booking_id || null;
}

module.exports = { routeRequestQuotation, continueRequest, bookingOfQuote, RUNNING, FINISHED };
