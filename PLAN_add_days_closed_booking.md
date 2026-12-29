# Plan: Add days to a closed booking

Status: planned 2026-12-29. Nothing built.

## 1. Goal

A booking is Completed or Terminated, and the admin finds that care was also given on days before its start or after its end, sometimes with a gap in between. They add those days, with staff pay and a client invoice for each, on the original booking. The booking stays closed and nobody is messaged.

The same work closes a gap: staff can currently be assigned to a closed booking, which can make it Active again.

## 2. Decisions

Defaults chosen in this plan. Change any that are wrong.

| Topic | Default |
|---|---|
| Statuses | `COMPLETED` and `TERMINATED`. Not `CANCELLED` |
| Service models | Live-in first (stage 2), shift-based later (stage 4). Not visiting: a visit is one day, so a second one is a new booking |
| Which days | One unbroken run, entirely before the booking's start or entirely after its end. Never in the future. At most 31 days per submission |
| Gap between the run and the booking | Allowed, any length. Recorded as a finished pause, so gap days are never counted, paid or invoiced. Over 60 days, show a warning suggesting a new booking, but allow it |
| Days in the run with no care | Turn off both pay and invoice for that day. It is recorded as skipped |
| Staff | One staff member per submission. Defaults to the last one on the booking (first one, when adding before the start) |
| Amounts | Pay defaults to that staff member's rate, invoice to the booking's rate. Both editable per day |
| Payment | Drawn from the client's unreserved wallet money, as for any invoice. The rest shows as owed on the closed booking |
| Status, settlement, salesperson credit | Unchanged |
| Messages | None to the client or staff |
| Reason | Required |
| Permission | New `BOOKING_ADD_CLOSED_DAYS`, super admin only until granted. Paying also needs `ATTENDANCE_CONFIRM_SALARY`; invoicing also needs `BOOKING_CONFIRM_DAILY_INVOICE` |

## 3. Stage 1: the staff-assignment fix

Can be deployed on its own, first.

| Where | Today | Change |
|---|---|---|
| `staffAssignmentController.assignStaffToBooking` | No status check. Sets the booking `ACTIVE`, in a query after the main transaction | Lock the booking and refuse closed ones inside the transaction. Move the booking update into the same transaction |
| `shiftPatternController.assignStaffToSlot` | No status check. Leaves an active assignment on a closed booking | Refuse closed bookings |
| `shiftPatternController.reassignSlotStaff`, `createOrChangeShiftPattern` | No status check | Refuse closed bookings |
| `booking_staff_assignment.jsx` | Opens for any booking by URL | For a closed booking, show "This booking is closed" and a link back, not the form |
| `BookingDetailPageV2.jsx` "Assign Staff" (two places) and "Initiate Swap" | Hidden only when Terminated | Hide when Completed too |

Closed means `COMPLETED`, `TERMINATED` or `CANCELLED`. One shared helper, returning 409: "This booking is closed. Staff can't be assigned to it."

Before deploying, run a read-only production check for closed bookings that still have `ACTIVE` or `SCHEDULED` assignments. Report them; do not change them automatically.

## 4. Stage 2: Add days, live-in (backend)

New `services/closedBookingDays.js` with `previewAddDays` and `applyAddDays`, in the style of `logoutDateCorrection.js`.

Routes, both with `coordinatorLock` and the new permission:
- `POST /bookings/:id/closed-days/preview`: writes nothing
- `POST /bookings/:id/closed-days`

Body: `staff_profile_id`, `from`, `to`, `days: [{ service_date, pay, amount, invoice, invoice_amount }]`, `reason`, plus `expected_start`, `expected_end` and `expected_totals`, so a stale screen is refused.

### Blocks
- Booking not closed, or not live-in.
- Run overlaps the booking's dates, is in the future, or is over 31 days.
- A day already has a decided invoice or attendance record on this booking.
- Staff member was on another booking on those days (dual-booking rule respected) or on approved leave. Check completed assignments as well as active ones, because these days are in the past.
- Every day has both pay and invoice off.

### Apply, in one transaction
1. Lock the booking, rerun the preview, compare the expected values.
2. Staff assignment:
   - No gap and same staff member as the adjoining assignment: extend that assignment's start or end date.
   - Otherwise, including the same person after a gap: insert a new assignment already `COMPLETED`, with both dates set. Extending across a gap would show them on duty during it.
   - Never set `staff_profiles.current_status`; they may be working elsewhere now.
3. Move `bookings.start_date` back, or `bookings.actual_end_time` forward keeping its time of day. The Care Timeline takes its day range from these.
   - If there is a gap, insert a finished `booking_pauses` row: `paused_date` is the last care day before the gap, `resumed_date` the first care day after it, `resumed_at` set. The timeline already locks and skips the days between those two dates.
4. Per day: attendance row, then `applySalaryDecision`; client side through `applyInvoiceDecision`. Do not write ledger rows directly.
5. `releaseClosedBookingSurplus`, then `reconcileBookingDays`. The first returns any money left over on the booking, because the invoice step draws from the wallet without looking for it.
6. After commit, log `CLOSED_BOOKING_DAYS_ADDED` with days, amounts, staff and reason.

### Already safe, checked in the code
- `checkAndFlagBookingOverdue` only changes `ACTIVE` bookings, so an unpaid added day will not reopen this one.
- Salary rows are dated on the day worked, and unpaid days appear in Record payout whatever the booking's status.
- The client statement dates care charges by service day.

### Data (`migrate.js`)
`booking_staff_assignments.added_after_close BOOLEAN NOT NULL DEFAULT false`, set on new assignments from step 2.

## 5. Stage 3: Add days, live-in (screen)

**Add days** button in the booking header, shown for closed live-in bookings with the permission. It opens `AddClosedDaysModal.jsx`:

1. **Days and staff:** before the start or after the end, first and last day, staff member, pay rate. If there is a gap, say so: "No care from 6 to 19 December. These days won't be charged."
2. **Decide each day:** reuse `ResumePastDaysCalendar` (pay and invoice toggles, amount per day). Its footer says the nightly run takes over tomorrow, so pass different text.
3. **Check and save:** total staff pay, total invoiced, amount the wallet covers, amount left owing, new booking dates, reason.

Also:
- `allocationHistoryModel.js` asks for in/out times wherever two assignments follow each other. Skip that on either side of an `added_after_close` assignment, or the booking shows a false "missing in/out time" banner.
- Add the action's label to the activity log.

## 6. Stage 4: shift-based

Separate because more moves with it: each day needs a shift, shifts belong to a pattern with its own dates, and adding earlier days means moving the pattern's start as `bookingStartDate.js` does. The modal then shows one row per shift per day. Build only if closed shift bookings need this in practice.

## 7. Undoing a mistake

Existing **Revoke** and **Correct** work on closed bookings, so a wrong day's money can be reversed or its amount changed. Revoking does not move the booking's dates back. A full "remove added days" action is left out of this plan.

## 8. Tests

On a local copy of production, inside transactions that are rolled back:

- 2 days after the end, same staff: 2 salaries, 2 invoices, end date moved, status unchanged, no active assignment left.
- 2 days before the start, different staff: start date moved, no false time banner.
- Care resuming 2 weeks after the end, and care 2 weeks before the start: gap days locked on the timeline, not counted as served or overdue, no pay or invoice. Same staff member on both sides of the gap.
- A second run added after an earlier one.
- Wallet covers all, part and none of the invoices: owed amount agrees on the booking page, client page and statement.
- Terminated booking; a day with pay only; a day with invoice only; a skipped day in the middle.
- Each block in section 4, and the same request sent twice.
- Nightly run afterwards: no new charge or pay on the booking.
- Added days appear in Record payout and can be paid.
- Stage 1: each endpoint refuses a closed booking and still works for Pending, Active and Overdue ones.

Then a browser click-through, which the backend tests do not replace.

## 9. Deploy

1. Stage 1 alone.
2. Stages 2 and 3 together: run `migrate.js`, deploy, grant `BOOKING_ADD_CLOSED_DAYS` to the chosen people.

## 10. Questions to settle

1. Who should have the permission besides super admins?
2. Is shift-based needed now, or can it wait?
