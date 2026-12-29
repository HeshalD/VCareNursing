// services/closedBookings.js
//
// The one definition of a closed booking, and the guard that keeps staff from being put on one.
// Assigning staff used to flip a COMPLETED booking back to ACTIVE without a trace, which
// restarted the nightly pay and invoices. A closed booking is now changed only on purpose:
// "Add days" (services/closedBookingDays.js) or "Reopen booking" (services/bookingReopen.js).

const CLOSED_BOOKING_STATUSES = ['COMPLETED', 'TERMINATED', 'CANCELLED'];
const CLOSED_ASSIGN_MESSAGE = "This booking is closed. Staff can't be assigned to it.";

const isClosedBooking = (status) => CLOSED_BOOKING_STATUSES.includes(status);

const httpError = (statusCode, message) => {
    const err = new Error(message);
    err.statusCode = statusCode;
    return err;
};

// Locks the booking so it can't be closed (or staffed twice) while staff are being put on it,
// and refuses a closed one. Runs on the caller's open transaction.
async function lockBookingForStaffing(client, booking_id) {
    const res = await client.query(
        `SELECT booking_id, booking_code, status, service_model FROM bookings WHERE booking_id = $1 FOR UPDATE`,
        [booking_id]
    );
    if (res.rows.length === 0) throw httpError(404, 'Booking not found');
    if (isClosedBooking(res.rows[0].status)) throw httpError(409, CLOSED_ASSIGN_MESSAGE);
    return res.rows[0];
}

module.exports = { CLOSED_BOOKING_STATUSES, CLOSED_ASSIGN_MESSAGE, isClosedBooking, httpError, lockBookingForStaffing };
