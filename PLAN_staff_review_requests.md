# Plan — Per-staff reviews, review requests, single admin Reviews page

Status: BUILT 2026-12-25 (Phases 1–5), uncommitted, not deployed. Migration ran on the local DB. Backend tested with a script (24/24 checks pass); the UI builds but has not been clicked through in a browser. Phase 6 not built.

Changes from the plan during the build:
- Eligible bookings also include `PAUSED` (counted as "ongoing").
- Assignments with status `CANCELLED` or `SCHEDULED` don't count as "worked".
- The client detail page "Send Review Request" button sends one request per staff member not yet reviewed, and a new "Manage Reviews" button opens `/admin/reviews?search=<booking code>`.
- A send blocked by message settings is stored as FAILED with "turned off in message settings".
- Reviews by staff ID, by client ID and by review ID are now restricted (they had no ownership check before).
- The self-review guard was broken (it used `parseInt` on a UUID); it now matches on user_id.

## Goal
1. A client can review **each staff member** who worked a booking (swaps included).
2. An admin can **request a review per staff member**, several per booking.
3. One admin page shows every ongoing and completed booking × staff member, with or without a review, and every action on it.

## Decisions already made
- One WhatsApp message **per staff member**, using the existing `vcare_review_request` template (`{{1}}` client, `{{2}}` service, `{{3}}` staff). No template change.
- No minimum-days rule: every staff member who worked the booking can be reviewed or requested.
- Staff portal keeps showing client names.
- Reviews with no booking are not shown on the new page.
- Automatic requests and reminders: **on hold**. The `review_requests` table below is built so they can be added later without schema changes.

## Answered 2026-12-25
- **Q1 "confirm":** an admin approves each client-written review before it goes public. Admin-entered phone reviews go live straight away.
- **Q2 no-login link:** later (Phase 6). v1 sends the existing template and the client reviews in the portal.

---

## The core idea: a "review slot"
A slot is **booking × staff member who worked it × the booking's client**. Everything on the new page is a list of slots.

The staff on a booking = distinct `booking_staff_assignments.staff_profile_id` for the booking, plus `bookings.assigned_staff_id` if it is missing from that list (same rule as `getBookingStaffForReview`).
Work dates per staff = `MIN(service_start_date)` → `MAX(COALESCE(service_end_date, today))` from `booking_staff_assignments`. Shown as "worked 1–10 Nov".

Eligible bookings: status `ACTIVE`, `COMPLETED`, `TERMINATED`. This is the existing client rule. "Ongoing" means ACTIVE.

Slot state, derived in this order:
| State | Rule |
|---|---|
| Reviewed – awaiting approval | review exists, `approval_status = 'PENDING'` |
| Reviewed – live | review approved and `is_visible` |
| Reviewed – hidden | review approved, `is_visible = false` |
| Requested | no review, latest request `SENT` |
| Request failed | no review, latest request `FAILED` |
| Not requested | no review, no request |

---

## Phase 1 — Database + bug fixes (about 2 h)

### Migration (`backend/migrate.js`)
1. Replace the review uniqueness rule (fixes **bug 1**):
   - `DROP INDEX IF EXISTS uniq_review_per_booking`
   - `CREATE UNIQUE INDEX uniq_review_per_booking_staff ON staff_reviews(booking_id, client_profile_id, staff_profile_id) WHERE booking_id IS NOT NULL AND deleted_at IS NULL`
   - Safe: the old rule was stricter, so no existing rows can clash.
2. New columns on `staff_reviews`:
   - `approval_status VARCHAR(10) NOT NULL DEFAULT 'APPROVED'` (`PENDING` / `APPROVED` / `REJECTED`). Existing rows become APPROVED.
   - `approved_by UUID`, `approved_at TIMESTAMPTZ`, `rejection_reason TEXT`
   - `edited_at TIMESTAMPTZ`, `edited_by UUID`, `edit_reason TEXT`
   - `deleted_at TIMESTAMPTZ`, `deleted_by UUID`, `delete_reason TEXT` (soft delete, so the audit trail is kept)
   - `follow_up_complaint_id UUID` (set when a complaint is raised from a low rating)
3. New table `review_requests`:
   ```
   request_id UUID PK, booking_id UUID NOT NULL → bookings ON DELETE CASCADE,
   staff_profile_id UUID NOT NULL, client_profile_id UUID NOT NULL,
   channel VARCHAR(20) DEFAULT 'WHATSAPP',
   status VARCHAR(12) NOT NULL  -- SENT / FAILED / COMPLETED
   error TEXT, review_id UUID → staff_reviews ON DELETE SET NULL,
   sent_by UUID → users, sent_at TIMESTAMPTZ DEFAULT now(),
   source VARCHAR(12) DEFAULT 'MANUAL'  -- MANUAL / BULK (AUTO is reserved for later)
   INDEX (booking_id, staff_profile_id)
   ```
   One row per send. A resend adds a row, so the history is kept.
4. Backfill: none. Old `REVIEW_REQUEST_SENT` activity-log rows have no staff, so they can't be matched to a slot.

### One rule for "counts publicly"
Add a SQL fragment in the controller: `is_visible AND approval_status = 'APPROVED' AND deleted_at IS NULL`. Use it everywhere reviews are read for display or averages:
- `updateStaffRating`, `getReviewsByStaffId`, `getReviewStatistics` (`staffReviewController.js`)
- staff overview reviews (`staffController.js:626`, `:635`)
- `complaintController.js:478-479` (fixes **bug 5**, which currently counts hidden reviews)
- client detail reviews (`clientController.js:503`). Admin view: show all except deleted, with state badges.

### Bug fixes
- **Bug 2:** `ClientBookings.jsx:258` sends `review_text: null` and the backend rejects it. Fix: make `review_text` optional in `createReview` and `adminCreateReview`, so rating-only reviews are allowed. The UI keeps the text box.
- **Bug 3:** move `GET /unreviewed-bookings` above `GET /:review_id` in `staffReviewRoutes.js`. The new slots endpoint replaces it, so delete `getUnreviewedBookings` and its api.js method.
- **Bug 4:** `updateReview` / `deleteReview` check `role !== 'admin'`, which never matches real roles. Split them: client routes keep owner-only checks; admin edit/delete become new routes with permissions (Phase 5).

---

## Phase 2 — Backend: slots, requests, per-staff create (about 4 h)

### `createReview` (client) — per staff
- Require `booking_id` from now on. The client UI always sends it.
- Check the staff member worked the booking. Reuse the admin check (`assigned_staff_id` or a `booking_staff_assignments` row) as a shared helper `staffWorkedBooking(booking_id, staff_profile_id)`.
- Duplicate check: per booking + client + **staff**.
- Insert with `approval_status = 'PENDING'` (Q1 = A). Do not recalculate the rating until it is approved.
- Mark any open `review_requests` for that slot as `COMPLETED` and set `review_id`.

### `fetchReviewableBookingsForClient` → one row per slot
Return a row for every staff member who worked the booking and has no review from this client yet. Fields: booking id/code/service, staff name/code/designation/photo, worked_from, worked_to. Used by `ClientReviews.jsx` and `ClientBookings.jsx`.

### `adminCreateReview`
- Keep the per-staff duplicate check. It is valid once the index changes.
- Insert as `APPROVED`. The admin is entering it, so it needs no second approval.
- Complete open requests for that slot, as above.

### New: `GET /staff-reviews/admin/slots` (perm `VIEW_STAFF_REVIEWS`)
- Query params: `page`, `limit`, `booking_status` (`ongoing` | `completed` | `all`), `state` (one of the slot states, or `low_rating`), `search` (client, staff, booking code, phone), `from` / `to` (booking start).
- One SQL query: eligible bookings → staff list (CTE) → LEFT JOIN review for the slot (not deleted) → LEFT JOIN LATERAL latest request plus request count.
- Returns slots plus `counts` per state for the KPI cards at the top of the page.

### New: `POST /staff-reviews/admin/requests` (perm `REVIEW_SEND_REQUEST`)
- Body: `{ slots: [{ booking_id, staff_profile_id }] }`. One endpoint serves single sends and bulk sends.
- For each slot: check it is eligible, has no review and the client has a mobile number. Send the existing template with that staff member's name, then insert a `review_requests` row (`SENT`, or `FAILED` with the error).
- Skip a slot if it was requested in the last 24 h, so a double-click can't send twice. Report it as skipped.
- Sends run one after another, not in parallel, to stay within WhatsApp rate limits.
- Returns `{ sent, failed: [{slot, error}], skipped: [{slot, reason}] }`.
- One activity-log row per send: `REVIEW_REQUEST_SENT`, now with `staff_profile_id`.
- Remove the old `POST /send-review-request`. The client detail page switches to the new endpoint (Phase 3).

### New: `GET /staff-reviews/admin/slots/:booking_id/:staff_profile_id/requests`
Request history for the row's expand panel.

---

## Phase 3 — Client side + client detail page (about 2 h)
- **`ClientReviews.jsx`:** the booking dropdown becomes a list of slots: "Home Nursing · Nimal Perera · worked 1–10 Nov". A pending review shows an "Awaiting approval" pill in the client's own list.
- **`ClientBookings.jsx`:** the "Review" button opens a picker listing the booking's staff. Each staff member has their own Review button, or "Reviewed" once done.
- **`client_detail_page.jsx` bookings tab:** the single "Request review" button becomes a per-staff menu that calls the new requests endpoint. `is_reviewed` (`clientController.js:1216`) becomes "x of y staff reviewed".
- Client success message: "Thanks — your review will appear once approved."

---

## Phase 4 — The single admin Reviews page (about 6 h)
Rebuild `client/src/modules/admin/reviews/AdminReviewsPage.jsx`. The route and sidebar entry stay the same.

**Top:** KPI cards with counts per state. Each card filters the table when clicked: Not requested · Requested · Awaiting approval · Live · Hidden · Low rating (≤ 2★).

**Toolbar:** Ongoing / Completed / All toggle · search · date range · `+ Add Review` (existing 4-step modal) · `Send requests (n)`, shown when rows are ticked.

**Table, one row per slot:** checkbox · Booking (code + status pill, links to the booking) · Client (link, phone) · Staff (link, code, "worked 1–10 Nov") · State pill · Rating stars · Last request ("sent 3 d ago · 2 sends") · Actions.

**Row actions (shown according to state and permissions):**
| State | Actions |
|---|---|
| Not requested | Request · Add review (phone) |
| Requested / failed | Resend · Add review (phone) · History |
| Awaiting approval | Approve · Reject (reason) · Edit |
| Live | Hide · Edit · Delete · Create complaint (if ≤ 2★) |
| Hidden | Show · Edit · Delete |

**Expand row:** full review text, who submitted it (client or admin by phone), request history, edit/approval trail, and the linked complaint if one exists.

**Add Review modal:** reuse it as is. Also open it from a row with the client, booking and staff already filled in, so it jumps to the rating step.

**Bulk send:** tick rows, then "Send requests". A confirm popup shows how many will be sent and how many skipped (already reviewed, no mobile number, requested in the last 24 h), then the result.

---

## Phase 5 — Approval, low ratings, admin edit/delete (about 3 h)

### New permissions (`backend/config/permissions.js`)
- `REVIEW_APPROVE`: approve or reject client reviews
- `REVIEW_EDIT`: edit rating or text (reason required)
- `REVIEW_DELETE`: soft delete (reason required)
- Grant to the same roles that hold `REVIEW_TOGGLE_VISIBILITY` today. Grant on prod at deploy.

### New routes
- `PATCH /admin/:review_id/approve` and `PATCH /admin/:review_id/reject {reason}`. Approve runs `updateStaffRating`.
- `PATCH /admin/:review_id {rating?, review_text?, reason}` sets `edited_*` and recalculates.
- `DELETE /admin/:review_id {reason}` sets `deleted_*`, recalculates and frees the slot so the client can review again.
- Client `PUT` / `DELETE /:review_id` stay owner-only and are no longer used by admins.

### Low rating → complaint
- Any live or pending review with rating ≤ 2 gets a red "Follow up" flag and appears under the Low rating card.
- "Create complaint" opens the existing admin complaint form (`POST /complaints/admin`, perm `COMPLAINT_CREATE_ON_BEHALF`) with the client, booking and staff filled in and the review text quoted. On success, save `follow_up_complaint_id` and show a link to the complaint on the row.
- Check during the build that the complaint form accepts booking and staff prefill. If it doesn't, add a `?review=` query param.

### Activity log
New action types: `REVIEW_APPROVED`, `REVIEW_REJECTED`, `REVIEW_EDITED_BY_ADMIN`, `REVIEW_DELETED_BY_ADMIN`, `REVIEW_COMPLAINT_RAISED`. `REVIEW_REQUEST_SENT` now records the staff member. Add labels in `client/src/modules/admin/activity_log/activityLogConstants.js`.

---

## Phase 6 — Later, needs answers or Meta approval
- No-login review link (Q2): a new template with a URL button, `/review/:token` public page, and a token column on `review_requests`. Follow the pattern in `clientReceiptUploadRoutes.js`.
- Automatic requests and one reminder (on hold): a cron that inserts `review_requests` rows with `source = 'AUTO'`.

---

## Files touched
Backend: `migrate.js`, `controllers/staffReviewController.js`, `routes/staffReviewRoutes.js`, `config/permissions.js`, `controllers/staffController.js`, `controllers/clientController.js`, `controllers/complaintController.js`.
Frontend: `api/api.js`, `modules/admin/reviews/AdminReviewsPage.jsx` (rebuilt, possibly split into `ReviewSlotsTable.jsx`, `ReviewRowActions.jsx`, `BulkRequestModal.jsx`), `modules/client/ClientReviews.jsx`, `modules/client/ClientBookings.jsx`, `modules/admin/user_managemnet/client_detail_page.jsx`, `modules/admin/activity_log/activityLogConstants.js`.

## Deploy checklist
1. Run `migrate.js` on prod.
2. Grant `REVIEW_APPROVE` / `REVIEW_EDIT` / `REVIEW_DELETE`.
3. Check that the staff averages on prod are unchanged after deploy. Every existing review is APPROVED, so they should match.

## Test checklist
- Booking with a swap (A → B): the client sees both, reviews both, and both save.
- An admin requests A and B on the same booking: 2 WhatsApp messages and 2 request rows.
- The client reviews A: A's slot becomes "Awaiting approval" and A's request becomes COMPLETED. B stays "Requested".
- Approve: A's average changes. Reject: it doesn't.
- 1★ review → Create complaint → the row links to the complaint.
- Bulk send of 5 slots, 1 with no mobile number: 4 sent, 1 skipped.
- Delete a review: the slot returns to "Not requested" or "Requested" and the average recalculates.
- Rating-only client review saves (bug 2).
