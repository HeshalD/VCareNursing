// services/undoRevoke.js
//
// Puts a wrongly revoked day back: the staff pay, the client invoice, or both, at the amounts stored
// on the day.
//
// The original pay credit and charge were never removed when the day was revoked; a second entry
// cancelled them. Undoing removes that second entry, so the ledger reads exactly as it did before the
// revoke. (Adding a third entry instead would leave the returned payment looking like it still covers
// the day: the per-day payment allocation subtracts refunds by REVOKED rows.) What was removed is
// returned to the caller, which writes it to the activity log.
//
// Money that went back to the wallet is taken from the wallet again. If the revoke had used it to pay
// other unpaid days of the same booking, that payment is reduced instead. If neither holds enough,
// the money has been spent elsewhere and the undo is refused.

const { httpError } = require('./closedBookings');
const { getEarmarkedTotal, drawWalletForBooking } = require('./walletService');
const { reconcileBookingDays } = require('./dayAllocation');
const { releaseClosedBookingSurplus } = require('./bookingSurplus');

const cents = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
const rs = (n) => `Rs. ${Number(n || 0).toLocaleString('en-LK')}`;
const PARTS = ['PAY', 'INVOICE', 'BOTH'];

// Money the booking drew from the wallet after the revoke (the revoke itself does this when other days are unpaid).
const drawsSince = async (client, booking_id, since) => (await client.query(
    `SELECT t.transaction_id, t.amount, p.booking_payment_id, p.amount_received
     FROM transactions t
     JOIN LATERAL (
        SELECT booking_payment_id, amount_received FROM booking_payment_tracking p
        WHERE p.booking_id = t.booking_id AND p.status = 'VERIFIED' AND p.payment_method = 'WALLET'
          AND ABS(p.amount_received - t.amount) < 0.005
          AND ABS(EXTRACT(EPOCH FROM (COALESCE(p.payment_date, p.created_at) - t.created_at))) <= 120
        ORDER BY ABS(EXTRACT(EPOCH FROM (COALESCE(p.payment_date, p.created_at) - t.created_at))) LIMIT 1
     ) p ON true
     WHERE t.booking_id = $1 AND t.category = 'BOOKING_PAYMENT' AND t.transaction_type = 'CREDIT'
       AND t.payment_method = 'WALLET' AND t.created_at >= $2 AND t.amount > 0.005
     ORDER BY t.created_at DESC`,
    [booking_id, since]
)).rows;

const walletFreeFor = async (client, booking) => {
    const balance = Number((await client.query(
        `SELECT COALESCE(wallet_balance, 0) AS b FROM client_profiles WHERE client_profile_id = $1 FOR UPDATE`, [booking.client_id]
    )).rows[0]?.b || 0);
    const reserved = await getEarmarkedTotal(client, booking.client_id);
    const own = Number((await client.query(`SELECT COALESCE(wallet_earmarked, 0) AS e FROM bookings WHERE booking_id = $1`, [booking.booking_id])).rows[0].e);
    return { free: cents(Math.max(Math.min(balance, own + Math.max(balance - reserved, 0)), 0)), own };
};

/**
 * Undoes one revoked day on the caller's open transaction. `part` is PAY, INVOICE or BOTH.
 * Everything is checked before anything is written, except the wallet, which is checked as it is taken;
 * the caller rolls back on any error.
 */
async function undoRevokedDay(client, { booking_id, service_date, shift_slot_id = null, part = 'BOTH', reason, user_id, deciderName }) {
    const why = String(reason || '').trim();
    if (!why) throw httpError(400, 'A reason is required');
    if (!PARTS.includes(part)) throw httpError(400, 'Choose staff pay, client invoice or both');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(service_date || ''))) throw httpError(400, 'A valid day is required');

    const booking = (await client.query(
        `SELECT booking_id, client_id, status, scheduled_end_time FROM bookings WHERE booking_id = $1 FOR UPDATE`, [booking_id]
    )).rows[0];
    if (!booking) throw httpError(404, 'Booking not found');
    if (booking.status === 'CANCELLED') throw httpError(409, 'This booking was cancelled.');

    const attendance = part === 'INVOICE' ? [] : (await client.query(
        `SELECT t.*, a.service_start_date::text AS s, a.service_end_date::text AS e, sp.full_name
         FROM staff_daily_attendance t
         JOIN booking_staff_assignments a ON a.assignment_id = t.assignment_id
         JOIN staff_profiles sp ON sp.staff_profile_id = t.staff_profile_id
         WHERE t.booking_id = $1 AND t.service_date = $2 AND t.shift_slot_id IS NOT DISTINCT FROM $3 AND t.salary_status = 'REVOKED'
         FOR UPDATE OF t`, [booking_id, service_date, shift_slot_id]
    )).rows;
    const invoices = part === 'PAY' ? [] : (await client.query(
        `SELECT * FROM booking_daily_invoices
         WHERE booking_id = $1 AND service_date = $2 AND shift_slot_id IS NOT DISTINCT FROM $3 AND status = 'REVOKED' FOR UPDATE`,
        [booking_id, service_date, shift_slot_id]
    )).rows;
    if (!attendance.length && !invoices.length) throw httpError(409, 'There is nothing revoked on this day to put back.');

    const covered = (await client.query(
        `SELECT 1 FROM booking_staff_assignments WHERE booking_id = $1 AND status IN ('ACTIVE', 'COMPLETED')
           AND service_start_date <= $2::date AND (service_end_date IS NULL OR service_end_date >= $2::date) LIMIT 1`, [booking_id, service_date]
    )).rows.length > 0;
    if (!covered) throw httpError(409, `Nobody was assigned to this booking on ${service_date} any more (a pause or log-out moved the dates). Correct the staff dates or add the day instead.`);

    const removed = [];
    const removeReversal = async (id) => {
        const tx = (await client.query(`SELECT * FROM transactions WHERE transaction_id = $1`, [id])).rows[0];
        if (tx) {
            removed.push({ transaction_id: tx.transaction_id, transaction_code: tx.transaction_code, category: tx.category, type: tx.transaction_type, amount: Number(tx.amount), notes: tx.notes, created_at: tx.created_at });
            await client.query(`DELETE FROM staff_wallet_transactions WHERE reference_id = $1`, [id]);
            await client.query(`DELETE FROM transactions WHERE transaction_id = $1`, [id]);
        }
        return tx;
    };

    // ── staff pay ────────────────────────────────────────────────────────────────
    const pay = [];
    for (const row of attendance) {
        if (service_date < row.s || (row.e && service_date > row.e)) {
            throw httpError(409, `${row.full_name} is no longer assigned on ${service_date}, so their pay can't be put back.`);
        }
        const amount = cents(row.salary_amount || 0);
        const original = row.salary_transaction_id && (await client.query(
            `SELECT amount FROM transactions WHERE transaction_id = $1 AND transaction_type = 'CREDIT'`, [row.salary_transaction_id]
        )).rows[0];
        if (amount > 0 && !original) throw httpError(409, `The original pay entry for ${row.full_name} on ${service_date} no longer exists, so it can't be put back automatically.`);

        await client.query(
            `UPDATE staff_daily_attendance
             SET salary_status = 'PAID', reversal_transaction_id = NULL, revoked_at = NULL, revoked_by_user_id = NULL,
                 revoked_by_name = NULL, revoke_reason = NULL, notes = CONCAT_WS(' | ', NULLIF(notes, ''), $2::text), updated_at = NOW()
             WHERE attendance_id = $1`, [row.attendance_id, `Revoke undone by ${deciderName}: ${why}`]
        );
        if (row.reversal_transaction_id) {
            const tx = await removeReversal(row.reversal_transaction_id);
            const back = cents(tx?.amount || 0);
            await client.query(`UPDATE staff_profiles SET current_earnings = COALESCE(current_earnings, 0) + $1 WHERE staff_profile_id = $2`, [back, row.staff_profile_id]);
            await client.query(`UPDATE staff_wallet SET balance = balance + $1, updated_at = NOW() WHERE staff_profile_id = $2`, [back, row.staff_profile_id]);
        }
        pay.push({ staff_name: row.full_name, amount, revoked_by: row.revoked_by_name, revoke_reason: row.revoke_reason });
    }

    // ── client invoice ───────────────────────────────────────────────────────────
    const invoiceResult = [];
    let amountPaidBack = 0;
    let endMovedBack = false;
    for (const row of invoices) {
        const amount = cents(row.amount || 0);
        if (row.settlement_action === 'BANK_REFUND') {
            throw httpError(409, `${rs(amount)} for ${service_date} was refunded to the client outside the system, so this can't be undone here. Decide with accounts how to charge it again.`);
        }
        const other = (await client.query(
            `SELECT 1 FROM booking_daily_invoices WHERE booking_id = $1 AND service_date = $2 AND daily_invoice_id <> $3 AND status = 'INVOICED'
               AND NOT COALESCE(is_additional, false) AND shift_slot_id IS NOT DISTINCT FROM $4 AND reschedule_id IS NULL
               AND (assignment_id IS NULL) <> ($5::uuid IS NULL) LIMIT 1`,
            [booking_id, service_date, row.daily_invoice_id, row.shift_slot_id, row.assignment_id]
        )).rows.length;
        if (other && !row.is_additional) throw httpError(409, `${service_date} is already invoiced another way, so putting this invoice back would charge the client twice.`);
        const charge = row.transaction_id && (await client.query(
            `SELECT amount FROM transactions WHERE transaction_id = $1 AND transaction_type = 'DEBIT'`, [row.transaction_id]
        )).rows[0];
        if (amount > 0 && !charge) throw httpError(409, `The original charge for ${service_date} no longer exists, so it can't be put back automatically.`);

        await client.query(`UPDATE booking_daily_invoices SET reversal_transaction_id = NULL WHERE daily_invoice_id = $1`, [row.daily_invoice_id]);
        const tx = row.reversal_transaction_id ? await removeReversal(row.reversal_transaction_id) : null;
        const refunded = tx ? cents(tx.amount) : 0;
        const unpaidDay = /\(unpaid/.test(tx?.notes || '');
        const extended = /\(booking extended\)/.test(tx?.notes || '');
        let fromWallet = 0;
        let fromDraws = 0;

        if (tx && !unpaidDay && !extended) {
            const { free, own } = await walletFreeFor(client, booking);
            fromWallet = cents(Math.min(refunded, free));
            let short = cents(refunded - fromWallet);
            for (const d of short > 0.005 ? await drawsSince(client, booking_id, row.revoked_at) : []) {
                if (short <= 0.005) break;
                const take = cents(Math.min(short, Number(d.amount)));
                await client.query(
                    `UPDATE transactions SET original_amount = COALESCE(original_amount, amount), amount = amount - $2, edited_at = NOW(),
                        edited_by_name = $3, edit_reason = $4, edit_count = COALESCE(edit_count, 0) + 1 WHERE transaction_id = $1`,
                    [d.transaction_id, take, deciderName, `Revoke of ${service_date} undone: the refund that funded this payment was taken back`]
                );
                await client.query(`UPDATE booking_payment_tracking SET amount_received = amount_received - $2 WHERE booking_payment_id = $1`, [d.booking_payment_id, take]);
                fromDraws = cents(fromDraws + take);
                short = cents(short - take);
            }
            if (short > 0.005) {
                throw httpError(409, `The ${rs(refunded)} returned for ${service_date} has already been spent (${rs(short)} of it is gone from the wallet), so the revoke can't be undone.`);
            }
            amountPaidBack = cents(amountPaidBack + refunded - fromDraws);
            if (fromWallet > 0) {
                await client.query(`UPDATE client_profiles SET wallet_balance = wallet_balance - $1 WHERE client_profile_id = $2`, [fromWallet, booking.client_id]);
                await client.query(`UPDATE bookings SET wallet_earmarked = GREATEST(COALESCE(wallet_earmarked, 0) - $1, 0) WHERE booking_id = $2`, [Math.min(fromWallet, own), booking_id]);
            }
        }

        await client.query(
            `UPDATE booking_daily_invoices
             SET status = 'INVOICED', reversal_transaction_id = NULL, settlement_action = NULL, revoked_at = NULL, revoked_by_user_id = NULL,
                 revoked_by_name = NULL, revoke_reason = NULL, notes = CONCAT_WS(' | ', NULLIF(notes, ''), $2::text), updated_at = NOW()
             WHERE daily_invoice_id = $1`, [row.daily_invoice_id, `Revoke undone by ${deciderName}: ${why}`]
        );

        // "Refund and extend" had pushed the planned end out by a day; take that day back.
        if (extended && !endMovedBack && booking.scheduled_end_time && ['ACTIVE', 'OVERDUE', 'PAUSED', 'SCHEDULED'].includes(booking.status)) {
            endMovedBack = (await client.query(
                `UPDATE bookings SET scheduled_end_time = scheduled_end_time - interval '1 day'
                 WHERE booking_id = $1 AND scheduled_end_time - interval '1 day' > NOW() RETURNING booking_id`, [booking_id]
            )).rows.length > 0;
        }
        invoiceResult.push({ amount, settlement_action: row.settlement_action, from_wallet: fromWallet, from_later_payments: fromDraws, revoked_by: row.revoked_by_name, revoke_reason: row.revoke_reason });
    }

    let drawn = 0;
    if (invoices.length) {
        await client.query(
            `UPDATE bookings SET amount_paid = LEAST(COALESCE(amount_paid, 0) + $2,
                (SELECT COALESCE(SUM(amount_received), 0) FROM booking_payment_tracking WHERE booking_id = $1 AND status = 'VERIFIED'))
             WHERE booking_id = $1`, [booking_id, amountPaidBack]
        );
        // A day that was unpaid when it was revoked is owed again: pay what the wallet can, as for any invoice.
        const { getBookingFinancialTotals } = require('./bookingSettlement');
        const { total_invoiced, total_paid } = await getBookingFinancialTotals(client, booking_id);
        const owed = cents(Math.min(total_invoiced - total_paid, invoiceResult.reduce((s, i) => s + i.amount, 0)));
        if (owed > 0.005) drawn = await drawWalletForBooking(client, { booking_id, client_id: booking.client_id, maxAmount: owed, verified_by: user_id || null });
        await releaseClosedBookingSurplus(client, booking_id);
        await reconcileBookingDays(client, booking_id);
        const { checkAndFlagBookingOverdue } = require('./billingService');
        await checkAndFlagBookingOverdue(client, booking_id);
    }
    return { service_date, shift_slot_id, part, pay, invoices: invoiceResult, wallet_applied: drawn, planned_end_moved_back: endMovedBack, removed_entries: removed };
}

module.exports = { undoRevokedDay };
