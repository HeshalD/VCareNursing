# Implementation Plan: Client Complaints

> **Status (2026-11-29): built, all 3 phases.** Uncommitted. Tested on the local DB (controller + HTTP smoke tests) and `vite build`; not yet clicked through in a browser.
> Differences from the plan below:
> - Quick actions open the existing booking/client/invoice page in a new tab with an "Acting on complaint" banner. The admin then uses that page's own button (e.g. Swap). It does not auto-open the swap modal.
> - Actions are linked via an `X-Complaint-Id` header handled by `backend/middleware/complaintLink.js`, not by editing each controller.
> - Salesperson reassignment is not auto-linked. Record it from the complaint with a manual action.
> - Rental "replace unit" and "deposit refund" use the existing rental endpoints (they already existed); nothing new was built.
> - WhatsApp messages also need `COMPLAINT_WA_TEMPLATES_APPROVED=true` after Meta approves the templates (see WHATSAPP_TEMPLATES.md §30).

Clients raise complaints about care staff, billing, bookings, products, administration and the portal. Admins triage, investigate, take corrective action (mostly existing admin actions, linked back to the complaint), and resolve. The client confirms or reopens.

Follows existing patterns: tables in `backend/migrate.js`, permissions in `backend/config/permissions.js`, `logActivity()` from `backend/utils/activityLogger.js`, S3 uploads via `backend/middleware/uploadMiddleware.js`, client pages under `client/src/modules/client/`, admin pages under `client/src/modules/admin/`.

---

## 1. Lifecycle

```
 Client submits (portal)          Admin logs on client's behalf (phone/WhatsApp)
          │                                     │
          └──────────────┬──────────────────────┘
                         ▼
                      OPEN ──────────────► (SAFETY category: priority forced URGENT,
                         │                   all super-admins notified immediately)
          admin opens/assigns
                         ▼
                    IN_REVIEW ◄──────────────────────────────┐
                    │   │   │                                │
         escalate   │   │   │ reject (reason required)       │ client reopens
                    ▼   │   ▼                                │ (within 7 days)
            ESCALATED   │  REJECTED ──► CLOSED (after 7 days)│
                    │   │                                    │
                    └───┤ resolve (outcome + client summary) │
                        ▼                                    │
                    RESOLVED ────────────────────────────────┘
                        │
       client clicks "Yes, resolved"  OR  7 days pass (cron)
                        ▼
                      CLOSED
```

| Status | Meaning | Client sees |
|---|---|---|
| `OPEN` | Submitted, nobody has picked it up | "Submitted" |
| `IN_REVIEW` | Assigned admin is investigating | "Being reviewed" |
| `ESCALATED` | Sent to super-admin | "Being reviewed" (escalation is internal) |
| `RESOLVED` | Admin closed it out with a resolution | "Resolved — please confirm" |
| `REJECTED` | Not upheld / invalid, with reason | "Closed — not upheld" + reason |
| `CLOSED` | Final | "Closed" |

**Outcome** on resolve: `UPHELD`, `PARTIALLY_UPHELD`, `NOT_UPHELD`. Used for staff complaint stats (only upheld/partially upheld count against a staff member).

---

## 2. Categories

Stored as `category` + `subcategory` codes. Single source of truth in `backend/constants/complaintCategories.js`, mirrored in `client/src/constants/complaintCategories.js`.

| Category code | Label | Subcategories | Suggested link |
|---|---|---|---|
| `STAFF_CONDUCT` | Care staff – conduct & care | `BEHAVIOUR`, `NEGLIGENCE`, `MISCONDUCT`, `SKILL_MISMATCH`, `PRIVACY` | booking + staff (required) |
| `STAFF_ATTENDANCE` | Care staff – attendance & scheduling | `LATE_ABSENT`, `FREQUENT_SWAPS`, `NO_LEAVE_COVER`, `CHANGE_REQUEST_IGNORED`, `SHIFT_NOT_FOLLOWED` | booking (required), staff |
| `BILLING` | Billing & payments | `WRONG_AMOUNT`, `BILLED_NO_SERVICE`, `PAYMENT_NOT_RECORDED`, `WALLET_REFUND`, `STATEMENT_FEES` | invoice / booking |
| `BOOKING` | Bookings & quotations | `QUOTE_MISMATCH`, `START_DELAY`, `PAUSE_TERMINATION`, `WRONG_DETAILS` | booking / quotation |
| `PRODUCT_RENTAL` | Products, rentals & delivery | `DEFECTIVE_WRONG_ITEM`, `RENTAL_FAULTY`, `DELIVERY_PICKUP`, `DEPOSIT_REFUND`, `MEDICINE_DELIVERY` | product / rental |
| `OTHER_SERVICE` | Ambulance, lab, doctor visits | `AMBULANCE`, `HOME_LAB`, `DOCTOR_VISIT` | — |
| `ADMIN_SERVICE` | Office & customer service | `OFFICE_STAFF`, `SLOW_RESPONSE`, `SALESPERSON`, `CASH_NO_RECEIPT`, `NOTIFICATIONS` | internal staff (admin-side only) |
| `PORTAL` | Client portal & app | `LOGIN_OTP`, `WRONG_DATA`, `PDF_DOWNLOAD` | — |
| `SAFETY` | Abuse or safety incident | `ABUSE`, `SAFETY_INCIDENT` | booking + staff |
| `OTHER` | Other | — | — |

`SAFETY` → `priority = 'URGENT'` server-side regardless of input.

---

## 3. Database (`backend/migrate.js`)

### 3.1 `complaints`

```sql
CREATE SEQUENCE IF NOT EXISTS complaint_code_seq;

CREATE TABLE IF NOT EXISTS complaints (
  complaint_id        UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  complaint_code      VARCHAR(15) UNIQUE
                      DEFAULT 'CP-' || LPAD(nextval('complaint_code_seq')::text, 6, '0'),
  client_profile_id   UUID NOT NULL REFERENCES client_profiles(client_profile_id),

  category            VARCHAR(30) NOT NULL,
  subcategory         VARCHAR(40),
  subject             VARCHAR(200) NOT NULL,
  description         TEXT NOT NULL,
  priority            VARCHAR(10) NOT NULL DEFAULT 'NORMAL'
                      CHECK (priority IN ('LOW','NORMAL','HIGH','URGENT')),
  status              VARCHAR(15) NOT NULL DEFAULT 'OPEN'
                      CHECK (status IN ('OPEN','IN_REVIEW','ESCALATED','RESOLVED','REJECTED','CLOSED')),
  source              VARCHAR(20) NOT NULL DEFAULT 'CLIENT_PORTAL'
                      CHECK (source IN ('CLIENT_PORTAL','ADMIN_ON_BEHALF')),
  preferred_contact   VARCHAR(10) CHECK (preferred_contact IN ('PHONE','WHATSAPP','EMAIL')),

  -- optional links (any combination)
  booking_id          UUID REFERENCES bookings(booking_id),
  staff_profile_id    UUID REFERENCES staff_profiles(staff_profile_id),
  internal_staff_id   UUID REFERENCES internal_staff(id),          -- set by admin only
  invoice_kind        VARCHAR(20),                                  -- 'DAILY' | 'INVOICE' | 'REG_FEE' | 'PRODUCT'
  invoice_ref_id      UUID,                                         -- id in the table named by invoice_kind
  quote_id            UUID,
  product_id          UUID,
  rental_agreement_id UUID,

  -- ownership & SLA
  assigned_to_user_id UUID REFERENCES users(user_id),
  escalated_to_user_id UUID REFERENCES users(user_id),
  sla_due_at          TIMESTAMP NOT NULL,
  first_response_at   TIMESTAMP,

  -- outcome
  resolution_outcome  VARCHAR(20) CHECK (resolution_outcome IN ('UPHELD','PARTIALLY_UPHELD','NOT_UPHELD')),
  resolution_summary  TEXT,          -- client-visible
  rejection_reason    TEXT,          -- client-visible
  resolved_at         TIMESTAMP,
  resolved_by_user_id UUID REFERENCES users(user_id),
  client_satisfied    BOOLEAN,       -- set when client confirms
  reopen_count        INTEGER NOT NULL DEFAULT 0,
  closed_at           TIMESTAMP,

  created_by_user_id  UUID REFERENCES users(user_id),
  created_at          TIMESTAMP NOT NULL DEFAULT NOW(),
  updated_at          TIMESTAMP NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_complaints_status_sla ON complaints(status, sla_due_at);
CREATE INDEX IF NOT EXISTS idx_complaints_client     ON complaints(client_profile_id);
CREATE INDEX IF NOT EXISTS idx_complaints_staff      ON complaints(staff_profile_id);
CREATE INDEX IF NOT EXISTS idx_complaints_booking    ON complaints(booking_id);
```

Overdue is computed, not stored: `status IN ('OPEN','IN_REVIEW','ESCALATED') AND sla_due_at < NOW()`.

### 3.2 `complaint_messages` — the timeline (replies, internal notes, system events)

```sql
CREATE TABLE IF NOT EXISTS complaint_messages (
  message_id      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  complaint_id    UUID NOT NULL REFERENCES complaints(complaint_id) ON DELETE CASCADE,
  kind            VARCHAR(15) NOT NULL
                  CHECK (kind IN ('CLIENT_REPLY','ADMIN_REPLY','INTERNAL_NOTE','SYSTEM')),
  body            TEXT NOT NULL,
  author_user_id  UUID REFERENCES users(user_id),
  author_name     VARCHAR(255),
  created_at      TIMESTAMP NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_complaint_messages_c ON complaint_messages(complaint_id, created_at);
```

Client API never returns `INTERNAL_NOTE`. `SYSTEM` rows are written on every status change ("Assigned to Nimali", "Resolved — upheld") and shown to the client in softened wording.

### 3.3 `complaint_attachments`

```sql
CREATE TABLE IF NOT EXISTS complaint_attachments (
  attachment_id   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  complaint_id    UUID NOT NULL REFERENCES complaints(complaint_id) ON DELETE CASCADE,
  message_id      UUID REFERENCES complaint_messages(message_id),
  file_url        TEXT NOT NULL,
  file_name       VARCHAR(255),
  mime_type       VARCHAR(100),
  is_internal     BOOLEAN NOT NULL DEFAULT FALSE,
  uploaded_by_user_id UUID REFERENCES users(user_id),
  created_at      TIMESTAMP NOT NULL DEFAULT NOW()
);
```

### 3.4 `complaint_actions` — corrective actions linked to a complaint

```sql
CREATE TABLE IF NOT EXISTS complaint_actions (
  action_id       UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  complaint_id    UUID NOT NULL REFERENCES complaints(complaint_id) ON DELETE CASCADE,
  action_type     VARCHAR(40) NOT NULL,
  -- STAFF_SWAP, ATTENDANCE_EDIT, DAY_REVOKE, AMOUNT_CORRECTION, RATE_CHANGE,
  -- PAYMENT_EDIT, PAYMENT_RECORDED, RECEIPT_REISSUE, INVOICE_CANCEL,
  -- BOOKING_PAUSE, BOOKING_RESUME, BOOKING_TERMINATE, START_DATE_CHANGE, QUOTE_EDIT,
  -- GOODWILL_CREDIT, STAFF_WARNING, STAFF_DEACTIVATE, SALESPERSON_REASSIGN,
  -- FORWARDED_TO_TECH, OTHER
  entity_type     VARCHAR(40),
  entity_id       VARCHAR(64),
  summary         TEXT NOT NULL,      -- "Swapped EMP-2616 → EMP-2702 from 2026-12-02"
  performed_by_user_id UUID REFERENCES users(user_id),
  created_at      TIMESTAMP NOT NULL DEFAULT NOW()
);
```

### 3.5 `staff_disciplinary_records` — warnings for care staff and internal staff

```sql
CREATE TABLE IF NOT EXISTS staff_disciplinary_records (
  record_id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  staff_profile_id  UUID REFERENCES staff_profiles(staff_profile_id),
  internal_staff_id UUID REFERENCES internal_staff(id),
  complaint_id      UUID REFERENCES complaints(complaint_id),
  level             VARCHAR(10) NOT NULL CHECK (level IN ('NOTE','VERBAL','WRITTEN','FINAL')),
  reason            TEXT NOT NULL,
  issued_by_user_id UUID REFERENCES users(user_id),
  created_at        TIMESTAMP NOT NULL DEFAULT NOW(),
  CHECK (staff_profile_id IS NOT NULL OR internal_staff_id IS NOT NULL)
);
```

### 3.6 Settings (`system_settings`)

| Key | Default |
|---|---|
| `complaint_sla_hours_urgent` | 4 |
| `complaint_sla_hours_high` | 24 |
| `complaint_sla_hours_normal` | 72 |
| `complaint_sla_hours_low` | 120 |
| `complaint_reopen_window_days` | 7 |
| `complaint_auto_close_days` | 7 |

`sla_due_at` = `created_at + hours(priority)`. Recomputed if priority changes. Reopen resets it from the reopen time.

---

## 4. Permissions (`backend/config/permissions.js`)

| Key | Category | Who by default |
|---|---|---|
| `VIEW_COMPLAINTS` | page | SUPER_ADMIN, COORDINATOR, ACCOUNTS, FRONTDESK |
| `COMPLAINT_CREATE_ON_BEHALF` | action | SUPER_ADMIN, COORDINATOR, FRONTDESK |
| `COMPLAINT_ASSIGN` | action | SUPER_ADMIN, COORDINATOR |
| `COMPLAINT_RESOLVE` | action (reply, note, resolve, reject) | SUPER_ADMIN, COORDINATOR, ACCOUNTS |
| `COMPLAINT_ESCALATE` | action | everyone with `VIEW_COMPLAINTS` |
| `COMPLAINT_GOODWILL_CREDIT` | action (moves money) | SUPER_ADMIN only |
| `STAFF_ISSUE_WARNING` | action | SUPER_ADMIN, COORDINATOR |

Corrective actions (swap, revoke, correct amount…) keep their **existing** permissions. The complaint page only shows the buttons the admin is allowed to use.

---

## 5. Backend

### 5.1 Files

| File | Purpose |
|---|---|
| `backend/constants/complaintCategories.js` | Category/subcategory codes, labels, default priority, required links |
| `backend/services/complaintService.js` | `createComplaint`, `computeSlaDue`, `changeStatus` (writes SYSTEM message + `logActivity`), `linkComplaintAction`, `getStaffComplaintStats` |
| `backend/services/complaintNotify.js` | Email (`utils/email.js`) + WhatsApp (`utils/whatsapp.js`) to client and admins |
| `backend/controllers/complaintController.js` | Client + admin handlers |
| `backend/routes/complaintRoutes.js` | Mounted at `/api/complaints` in `server.js` |
| `backend/middleware/uploadMiddleware.js` | Add `uploadComplaintFiles` (S3, max 5 files, 10 MB, images + PDF) |
| `backend/cron/complaintSla.js` | Hourly: overdue reminders, auto-close |

### 5.2 Client endpoints (`protect`, role = CLIENT, scoped to own `client_profile_id`)

| Method | Path | Notes |
|---|---|---|
| GET | `/api/complaints/link-options` | Client's bookings, staff who served those bookings, recent invoices, quotes, products/rentals — feeds the form pickers |
| POST | `/api/complaints` | multipart; validates links belong to this client; SAFETY → URGENT |
| GET | `/api/complaints/mine?status=open\|resolved\|all&page=` | List |
| GET | `/api/complaints/mine/:code` | Detail, timeline without INTERNAL_NOTE, attachments where `is_internal = false` |
| POST | `/api/complaints/mine/:code/messages` | Client reply (+ files). Not allowed when CLOSED |
| POST | `/api/complaints/mine/:code/confirm` | RESOLVED → CLOSED, `client_satisfied = true` |
| POST | `/api/complaints/mine/:code/reopen` | RESOLVED/REJECTED → IN_REVIEW within window; reason required; `reopen_count++`; same assignee |

### 5.3 Admin endpoints

| Method | Path | Permission |
|---|---|---|
| GET | `/api/complaints/admin/summary` | `VIEW_COMPLAINTS` — KPI counts + sidebar badge |
| GET | `/api/complaints/admin?status&category&priority&assignee&overdue&staff_id&client_id&q&page` | `VIEW_COMPLAINTS` |
| GET | `/api/complaints/admin/:id` | `VIEW_COMPLAINTS` — full detail, links resolved to codes/names, staff stats, actions |
| POST | `/api/complaints/admin` | `COMPLAINT_CREATE_ON_BEHALF` |
| PATCH | `/api/complaints/admin/:id/assign` | `COMPLAINT_ASSIGN` (self-assign allowed with `COMPLAINT_RESOLVE`) |
| PATCH | `/api/complaints/admin/:id` | `COMPLAINT_RESOLVE` — priority, category, links |
| POST | `/api/complaints/admin/:id/messages` | `COMPLAINT_RESOLVE` — `{ kind: ADMIN_REPLY \| INTERNAL_NOTE }`; first ADMIN_REPLY sets `first_response_at`, moves OPEN → IN_REVIEW |
| POST | `/api/complaints/admin/:id/escalate` | `COMPLAINT_ESCALATE` — `{ to_user_id, reason }` |
| POST | `/api/complaints/admin/:id/resolve` | `COMPLAINT_RESOLVE` — `{ outcome, summary }` |
| POST | `/api/complaints/admin/:id/reject` | `COMPLAINT_RESOLVE` — `{ reason }` |
| POST | `/api/complaints/admin/:id/actions` | `COMPLAINT_RESOLVE` — manual link (`OTHER`, `FORWARDED_TO_TECH`) |
| POST | `/api/complaints/admin/:id/goodwill-credit` | `COMPLAINT_GOODWILL_CREDIT` — `{ amount, note }` → wallet credit via `walletLedger`, new movement type `GOODWILL_CREDIT` |
| GET | `/api/staff/:id/complaints` | `VIEW_COMPLAINTS` — list + stats for staff detail page |
| GET/POST | `/api/staff/:id/disciplinary` | view: `VIEW_COMPLAINTS`; create: `STAFF_ISSUE_WARNING` |
| GET/POST | `/api/internal-staff/:id/disciplinary` | same |

### 5.4 Linking existing corrective actions

The complaint page opens the existing screens with `?complaint=<complaint_id>` (e.g. `/admin/bookings/:id?complaint=…&action=swap`). Those pages pass `complaint_id` in the request body. The following existing endpoints accept an optional `complaint_id` and, on success, call `linkComplaintAction()` in the same transaction:

| Existing action | `action_type` |
|---|---|
| Staff swap / reassign | `STAFF_SWAP` |
| Edit attendance in/out times | `ATTENDANCE_EDIT` |
| Day revoke (wallet / bank / write-off) | `DAY_REVOKE` |
| Amount correction (invoice / salary) | `AMOUNT_CORRECTION` |
| Rates tab change | `RATE_CHANGE` |
| Payment edit / void + reissue receipt | `PAYMENT_EDIT` / `RECEIPT_REISSUE` |
| Record payment / approve slip | `PAYMENT_RECORDED` |
| Invoice cancellation | `INVOICE_CANCEL` |
| Pause / resume / terminate | `BOOKING_PAUSE` / `BOOKING_RESUME` / `BOOKING_TERMINATE` |
| Change scheduled start | `START_DATE_CHANGE` |
| Salesperson reassign | `SALESPERSON_REASSIGN` |
| Deactivate staff account | `STAFF_DEACTIVATE` |

A small banner on those pages ("Acting on complaint CP-000123 · back to complaint") makes the context visible.

### 5.5 Notifications

| Event | Client | Admins |
|---|---|---|
| Created | Email: "We received CP-000123, reply within X hours" | Sidebar badge. URGENT: email + WhatsApp to all super-admins immediately |
| Admin reply | Email + WhatsApp: "New reply on CP-000123" | — |
| Escalated | — | Email to target super-admin |
| Resolved / Rejected | Email + WhatsApp with summary + link to confirm/reopen | — |
| Client reply / reopen | — | Email to assignee |
| SLA overdue (cron) | — | Email to assignee + super-admins, once per complaint |

WhatsApp messages need new Meta templates — add to `WHATSAPP_TEMPLATES.md` and submit for approval early (approval takes days).

### 5.6 Cron `backend/cron/complaintSla.js` (hourly)

1. Overdue reminder: open complaints past `sla_due_at` with no `SYSTEM` "overdue" message yet → notify, write SYSTEM message.
2. Auto-close: `RESOLVED`/`REJECTED` older than `complaint_auto_close_days` → `CLOSED`.

Both queries touch only complaint rows (no ledger side effects), so they are safe to test against a copy of prod.

### 5.7 Activity log

Every state change calls `logActivity({ actionType, entityType: 'COMPLAINT', entityId, details })`. Action types: `COMPLAINT_CREATED`, `COMPLAINT_ASSIGNED`, `COMPLAINT_REPLIED`, `COMPLAINT_NOTE_ADDED`, `COMPLAINT_ESCALATED`, `COMPLAINT_RESOLVED`, `COMPLAINT_REJECTED`, `COMPLAINT_REOPENED`, `COMPLAINT_CLOSED`, `COMPLAINT_ACTION_LINKED`, `COMPLAINT_GOODWILL_CREDIT`, `STAFF_WARNING_ISSUED`. Add them to the activity-log filter list.

---

## 6. Client UI

New files in `client/src/modules/client/`:
- `ClientComplaints.jsx` — list
- `ClientNewComplaint.jsx` — 2-step form
- `ClientComplaintDetail.jsx` — status + conversation

Routes in `App.jsx`: `/client/complaints`, `/client/complaints/new`, `/client/complaints/:code`.
Nav: add `{ icon: AlertCircle, label: 'Complaints', path: '/client/complaints' }` to `ClientLayout.jsx` after Reviews.
API methods in `client/src/api/api.js`.

### 6.1 My Complaints (`/client/complaints`)

```
┌───────────────────────────────────────────────────────────────────────────┐
│ Complaints                                            [ + New complaint ] │
│ Tell us when something isn't right. We reply within 3 days, urgent        │
│ safety issues within 4 hours.                                             │
├───────────────────────────────────────────────────────────────────────────┤
│  [ Open (2) ]  [ Resolved (1) ]  [ All ]                                   │
├───────────────────────────────────────────────────────────────────────────┤
│ ┌───────────────────────────────────────────────────────────────────────┐ │
│ │ CP-000123 · Care staff – attendance                 ● Being reviewed  │ │
│ │ Caregiver arrived 2 hours late on 3 days                              │ │
│ │ Booking BK-00346 · Submitted 27 Nov · Last reply 28 Nov              › │ │
│ └───────────────────────────────────────────────────────────────────────┘ │
│ ┌───────────────────────────────────────────────────────────────────────┐ │
│ │ CP-000119 · Billing & payments           ● Resolved — please confirm  │ │
│ │ Charged for 2 days while my mother was in hospital                    │ │
│ │ Invoice DI-04412 · Submitted 20 Nov · Resolved 22 Nov                › │ │
│ └───────────────────────────────────────────────────────────────────────┘ │
│                                                                           │
│ Empty state: "No complaints. If anything goes wrong, we want to know."    │
└───────────────────────────────────────────────────────────────────────────┘
```

Status pill colours: Submitted = grey, Being reviewed = blue, Resolved – please confirm = amber, Closed = green, Not upheld = slate.

### 6.2 New complaint — step 1: what is it about? (`/client/complaints/new`)

```
┌───────────────────────────────────────────────────────────────────────────┐
│ ← Back            New complaint                       Step 1 of 2         │
├───────────────────────────────────────────────────────────────────────────┤
│ What is your complaint about?                                             │
│                                                                           │
│ ┌──────────────────┐ ┌──────────────────┐ ┌──────────────────┐            │
│ │ 👤 Care staff –  │ │ 🕒 Care staff –  │ │ 💳 Billing &     │            │
│ │ conduct & care   │ │ attendance       │ │ payments         │            │
│ └──────────────────┘ └──────────────────┘ └──────────────────┘            │
│ ┌──────────────────┐ ┌──────────────────┐ ┌──────────────────┐            │
│ │ 📅 Bookings &    │ │ 📦 Products,     │ │ 🚑 Ambulance,    │            │
│ │ quotations       │ │ rentals, delivery│ │ lab, doctor      │            │
│ └──────────────────┘ └──────────────────┘ └──────────────────┘            │
│ ┌──────────────────┐ ┌──────────────────┐ ┌──────────────────┐            │
│ │ 🏢 Office &      │ │ 💻 Portal / app  │ │ ✏️ Other         │            │
│ │ customer service │ │                  │ │                  │            │
│ └──────────────────┘ └──────────────────┘ └──────────────────┘            │
│                                                                           │
│ ┌───────────────────────────────────────────────────────────────────────┐ │
│ │ ⚠ Abuse or safety incident                              (red tile)    │ │
│ │ If someone is in danger right now, call us:                           │ │
│ │ 077 393 9112 · 076 799 7796 · 077 700 4068 · 011 317 6545  (tap = call)│ │
│ │ Reports here go straight to senior management.                        │ │
│ └───────────────────────────────────────────────────────────────────────┘ │
└───────────────────────────────────────────────────────────────────────────┘
```

### 6.3 New complaint — step 2: details

Fields shown depend on the category (from `complaintCategories.js`).

```
┌───────────────────────────────────────────────────────────────────────────┐
│ ← Change category   Care staff – attendance               Step 2 of 2     │
├───────────────────────────────────────────────────────────────────────────┤
│ What happened? *                                                          │
│ ( ) Late / absent / left early   ( ) Swapped too often                    │
│ ( ) No cover during leave        ( ) Change request ignored               │
│ ( ) Shift times not followed                                              │
│                                                                           │
│ Which booking? *          [ BK-00346 · Elderly care · Mrs. Perera   ▾ ]   │
│ Which staff member?       [ Kamala S. (Nov 18 – now)                ▾ ]   │
│                           (only staff who served this booking)            │
│                                                                           │
│ Short title *             [ Caregiver arrived 2 hours late          ]     │
│ Describe what happened *  ┌─────────────────────────────────────────┐     │
│                           │ On 24, 25 and 27 Nov …                  │     │
│                           └─────────────────────────────────────────┘     │
│ Photos or documents       [ 📎 Add files ]  up to 5, max 10 MB each      │
│ How should we contact you? (•) WhatsApp  ( ) Phone  ( ) Email             │
│                                                                           │
│                                         [ Cancel ]  [ Submit complaint ]  │
└───────────────────────────────────────────────────────────────────────────┘
```

Billing category swaps the staff picker for `Which invoice?`. Products/rentals shows `Which product or rental?`.

Success screen:

```
┌───────────────────────────────────────────────────────────────────────────┐
│                         ✓ Complaint submitted                             │
│                     Your reference: CP-000123                             │
│      We'll reply by Mon 1 Dec, 10:00 AM. You'll get a WhatsApp message.   │
│            [ View complaint ]        [ Back to dashboard ]                │
└───────────────────────────────────────────────────────────────────────────┘
```

### 6.4 Complaint detail (`/client/complaints/:code`)

```
┌───────────────────────────────────────────────────────────────────────────┐
│ ← Complaints                                                              │
│ CP-000119 · Charged for 2 days while my mother was in hospital            │
│ Billing & payments › Billed for days with no service · Invoice DI-04412   │
│                                                                           │
│  ●──────────────●──────────────●──────────────○                           │
│  Submitted      Being reviewed Resolved       Closed                      │
│  20 Nov         20 Nov         22 Nov                                     │
├───────────────────────────────────────────────────────────────────────────┤
│ ┌─ Resolution ─────────────────────────────────────────────── (amber) ──┐ │
│ │ We removed the charges for 18 and 19 Nov (Rs. 9,600) and added the    │ │
│ │ amount to your wallet. It will be used for your next invoice.         │ │
│ │                                                                       │ │
│ │ Is this resolved for you?                                             │ │
│ │ [ Yes, resolved ]   [ No, reopen ]      You can reopen until 29 Nov   │ │
│ └───────────────────────────────────────────────────────────────────────┘ │
│                                                                           │
│ Conversation                                                              │
│ ┌───────────────────────────────────────────────────────────────────────┐ │
│ │ You · 20 Nov 09:12                                                    │ │
│ │ My mother was admitted to hospital on 18 Nov … [📎 discharge.pdf]     │ │
│ ├───────────────────────────────────────────────────────────────────────┤ │
│ │ · Your complaint is being reviewed by our team · 20 Nov 10:05         │ │
│ ├───────────────────────────────────────────────────────────────────────┤ │
│ │ VCare Support · 20 Nov 10:20                                          │ │
│ │ Thank you. We're checking the hospitalization dates now.              │ │
│ └───────────────────────────────────────────────────────────────────────┘ │
│ ┌───────────────────────────────────────────────────────────────────────┐ │
│ │ Write a reply…                                          [📎] [ Send ] │ │
│ └───────────────────────────────────────────────────────────────────────┘ │
└───────────────────────────────────────────────────────────────────────────┘
```

- Admin replies show "VCare Support", not the admin's name.
- "No, reopen" opens a small modal: "What still isn't right?" (required) → status back to "Being reviewed".
- After CLOSED: reply box hidden, banner "This complaint is closed. Raise a new one if you need help."

---

## 7. Admin UI

New folder `client/src/modules/admin/complaints/`:
- `AdminComplaintsPage.jsx` — inbox
- `AdminComplaintDetailPage.jsx` — workspace
- `ResolveComplaintModal.jsx`, `RejectComplaintModal.jsx`, `EscalateComplaintModal.jsx`
- `LogComplaintModal.jsx` — on behalf of client
- `GoodwillCreditModal.jsx`
- `IssueWarningModal.jsx` (reused on staff + internal staff pages)
- `ComplaintActingBanner.jsx` (shown on booking/payment pages opened with `?complaint=`)

Routes: `/admin/complaints`, `/admin/complaints/:id`.
Nav in `AdminLayout.jsx`: `{ icon: MessageSquareWarning, label: 'Complaints', path: '/admin/complaints', permKey: 'VIEW_COMPLAINTS', badge: openCount }`. Badge turns red when any URGENT or overdue exists. Poll `/admin/summary` every 60 s.

### 7.1 Complaints inbox (`/admin/complaints`)

```
┌───────────────────────────────────────────────────────────────────────────────────────────┐
│ Complaints                                                  [ + Log complaint for client ]│
├───────────────────────────────────────────────────────────────────────────────────────────┤
│ ┌──────────┐ ┌──────────┐ ┌──────────┐ ┌──────────────┐ ┌──────────────────┐              │
│ │ Open     │ │ Urgent   │ │ Overdue  │ │ Unassigned   │ │ Avg resolution   │              │
│ │   14     │ │   1 🔴   │ │   3 🟠   │ │    2         │ │ 1.8 days (30d)   │              │
│ └──────────┘ └──────────┘ └──────────┘ └──────────────┘ └──────────────────┘              │
│  (each card is a click-to-filter)                                                         │
├───────────────────────────────────────────────────────────────────────────────────────────┤
│ [Search code, client, staff…]  Status[Open ▾] Category[All ▾] Priority[All ▾]             │
│ Assignee[Anyone ▾]  ☐ Overdue only  ☐ Assigned to me                                      │
├────────────┬───────────────┬────────────────────┬──────────────┬──────┬──────────┬────────┬────────────┤
│ Code       │ Client        │ Category           │ Linked       │ Pri. │ Status   │ Owner  │ Reply due  │
├────────────┼───────────────┼────────────────────┼──────────────┼──────┼──────────┼────────┼────────────┤
│ CP-000125  │ R. Fernando   │ ⚠ Safety – abuse   │ BK-00351     │ URG  │ Open     │ —      │ 🔴 in 2h   │
│            │               │                    │ EMP-2650     │      │          │        │            │
│ CP-000123  │ S. Perera     │ Staff attendance   │ BK-00346     │ NORM │ In review│ Nimali │ 🟠 8h late │
│ CP-000121  │ K. Silva      │ Billing            │ DI-04412     │ NORM │ Escalated│ Admin  │ 1d 4h      │
│ CP-000119  │ M. Jayasuriya │ Product / rental   │ RNT-0031     │ LOW  │ Resolved │ Kasun  │ —          │
└────────────┴───────────────┴────────────────────┴──────────────┴──────┴──────────┴────────┴────────────┘
  Sort: urgent first, then overdue, then by reply due. Rows link to detail. Linked codes link to their pages.
```

### 7.2 Complaint workspace (`/admin/complaints/:id`)

Two columns. Left = conversation. Right = context and actions.

```
┌─────────────────────────────────────────────────────────────┬─────────────────────────────────────┐
│ ← Complaints                                                │ Status     [ In review ]             │
│ CP-000123 · Caregiver arrived 2 hours late on 3 days        │ Priority   [ Normal ▾ ]              │
│ Staff attendance › Late / absent · via Client portal        │ Owner      [ Nimali P. ▾ ]           │
│ 🟠 Reply was due 8h ago                                     │ Reply due  28 Nov 09:12 (overdue)    │
├─────────────────────────────────────────────────────────────┤──────────────────────────────────────┤
│ Client's complaint                                          │ CLIENT                               │
│ "On 24, 25 and 27 Nov Kamala arrived around 10am instead    │ S. Perera · 077 123 4567 · WhatsApp  │
│  of 8am…"   📎 photo1.jpg                                   │ 2 earlier complaints  ›              │
├─────────────────────────────────────────────────────────────┤──────────────────────────────────────┤
│ [ All ] [ Client conversation ] [ Internal notes ]          │ LINKED                               │
│                                                             │ Booking  BK-00346 · LIVE_IN · Active›│
│ ● System · 27 Nov 09:12 · Complaint submitted               │ Staff    Kamala S. (EMP-2616)      › │
│ ● System · 27 Nov 11:30 · Assigned to Nimali P.             │   ★ 4.1 (12 reviews)                 │
│ ┌ 🟡 Internal note · Nimali · 27 Nov 14:02 ───────────────┐ │   3 complaints · 2 upheld            │
│ │ Called Kamala — says bus delays. Attendance log shows   │ │   1 written warning (Oct)            │
│ │ in-time 10:05, 10:12, 09:58 on those days.               │ │ [ + Link record ]                    │
│ └─────────────────────────────────────────────────────────┘ │──────────────────────────────────────┤
│ ┌ Reply to client · Nimali · 27 Nov 15:40 ────────────────┐ │ QUICK ACTIONS  (for this category)   │
│ │ Thank you, we've confirmed the late arrivals and are    │ │ [ Swap staff ]                       │
│ │ arranging a replacement.                                │ │ [ Edit attendance times ]            │
│ └─────────────────────────────────────────────────────────┘ │ [ Revoke a day / refund ]            │
│                                                             │ [ Correct invoice amount ]           │
│ ┌─────────────────────────────────────────────────────────┐ │ [ Goodwill credit ]                  │
│ │ ( ) Reply to client   (•) Internal note                 │ │ [ Issue staff warning ]              │
│ │ ┌─────────────────────────────────────────────────────┐ │ │ [ Deactivate staff ]   (red)         │
│ │ │ Write…                                              │ │ │ (buttons hidden without permission)  │
│ │ └─────────────────────────────────────────────────────┘ │ │──────────────────────────────────────┤
│ │ [📎]                                  [ Send / Save ]   │ │ ACTIONS TAKEN                        │
│ └─────────────────────────────────────────────────────────┘ │ ✓ Staff swap EMP-2616 → EMP-2702     │
│                                                             │   from 29 Nov · Nimali · 28 Nov      │
│                                                             │ ✓ Revoked 1 day (wallet refund       │
│                                                             │   Rs. 4,800) · Nimali · 28 Nov       │
│                                                             │──────────────────────────────────────┤
│                                                             │ [ Escalate ]  [ Reject ]  [ Resolve ]│
└─────────────────────────────────────────────────────────────┴─────────────────────────────────────┘
```

- Reply box: internal-note mode has a yellow background so nobody sends an internal note to the client by mistake.
- Quick actions open the existing page/modal with `?complaint=<id>`. On return, "Actions taken" refreshes.
- Category-specific quick actions:

| Category | Quick actions |
|---|---|
| STAFF_CONDUCT / SAFETY | Swap staff, Issue warning, Deactivate staff, Goodwill credit |
| STAFF_ATTENDANCE | Swap staff, Edit attendance times, Revoke day, Issue warning |
| BILLING | Correct amount, Revoke day, Edit payment, Record payment, Cancel invoice, Goodwill credit |
| BOOKING | Change start date, Pause/Resume/Terminate, Edit quote, Correct rate |
| PRODUCT_RENTAL | Cancel/reissue invoice, Goodwill credit (replace unit / deposit refund: phase 3) |
| ADMIN_SERVICE | Reassign salesperson, Open cash register session, Issue warning (internal staff) |
| PORTAL | Forward to tech (logs `FORWARDED_TO_TECH`) |

### 7.3 Resolve modal

```
┌───────────────────────────────────────────────────────────┐
│ Resolve CP-000123                                     ✕   │
├───────────────────────────────────────────────────────────┤
│ Outcome *                                                 │
│ (•) Upheld  ( ) Partially upheld  ( ) Not upheld          │
│                                                           │
│ Message to client *  (they will see this)                 │
│ ┌───────────────────────────────────────────────────────┐ │
│ │ We confirmed the late arrivals. From 29 Nov a new     │ │
│ │ caregiver is assigned, and Rs. 4,800 was credited…    │ │
│ └───────────────────────────────────────────────────────┘ │
│                                                           │
│ Actions taken (from this complaint)                       │
│  ✓ Staff swap EMP-2616 → EMP-2702                         │
│  ✓ Revoked 1 day, wallet refund Rs. 4,800                 │
│  ⚠ No actions linked — are you sure? (shown if empty and  │
│    outcome is Upheld)                                     │
│                                                           │
│ Notify client by  ☑ WhatsApp  ☑ Email                     │
│                                    [ Cancel ] [ Resolve ] │
└───────────────────────────────────────────────────────────┘
```

Reject modal: same layout, "Reason (client will see this)" required, no outcome radio.
Escalate modal: pick super-admin, reason (internal).

### 7.4 Log complaint for client (modal from inbox, client detail page, booking detail page)

Same fields as client step 1 + step 2, plus `Client *` search picker (prefilled when opened from a client/booking page) and `Received via (Phone / WhatsApp / Walk-in)`. Source = `ADMIN_ON_BEHALF`.

### 7.5 Goodwill credit modal

```
┌───────────────────────────────────────────────┐
│ Goodwill credit · S. Perera                ✕  │
│ Amount (Rs.) *   [ 2,000      ]               │
│ Note *           [ Apology for late arrivals ]│
│ Goes to the client's wallet and appears on    │
│ their statement as "Goodwill credit".         │
│                         [ Cancel ] [ Credit ] │
└───────────────────────────────────────────────┘
```

### 7.6 Issue warning modal (staff detail, internal staff detail, complaint page)

Level (Note / Verbal / Written / Final), reason, linked complaint (prefilled). If this would be the 2nd FINAL, show "Consider deactivating this account."

### 7.7 Additions to existing admin pages

| Page | Addition |
|---|---|
| Staff detail page | Header chip `3 complaints · 2 upheld` next to rating. New **Complaints** tab: complaint list + Disciplinary records list + `[ Issue warning ]` |
| Internal staff detail | **Disciplinary** section + complaints where `internal_staff_id` = them |
| Client detail page | **Complaints** tab: list + `[ Log complaint ]` |
| Booking detail page | Badge `1 open complaint` in header, linking to it |
| Admin dashboard main | Widget: Open / Urgent / Overdue counts + 5 most urgent rows |
| Activity log | New `COMPLAINT_*` action types in the filter |
| Settings | SLA hours + reopen/auto-close days (system_settings) |

---

## 8. Build phases

| Phase | Scope | Estimate |
|---|---|---|
| **1. Core** | Migrations (3.1–3.4, 3.6), permissions, category constants, client list/new/detail, admin inbox + workspace (reply, internal note, assign, priority), resolve/reject/confirm/reopen, attachments, activity log | 3–4 days |
| **2. Actions & staff accountability** | `?complaint=` linking on existing endpoints + banner, Actions taken panel, `staff_disciplinary_records` + warning modal, staff/client/booking page tabs and badges, escalate | 3 days |
| **3. SLA, notifications, money** | Sidebar badge, dashboard widget, SLA cron, email notifications, WhatsApp templates, goodwill credit, log-on-behalf, settings UI, rental replace / deposit refund (check what `deposits` already supports first) | 2–3 days |

Total: about 8–10 working days.

### Testing checklist

1. Client cannot see or link another client's bookings, staff, invoices or complaints (try IDs in the API directly).
2. `INTERNAL_NOTE` and internal attachments never appear in client responses.
3. SAFETY complaint is URGENT even if the request body says LOW.
4. Reopen after the window → 400. Reply on CLOSED → 400.
5. Linked action rolls back with the action if the action's transaction fails.
6. Goodwill credit shows on the client wallet + statement and reconciles in `clientFinancials`.
7. Staff complaint counts only include `UPHELD` / `PARTIALLY_UPHELD`.
8. Cron run touches only complaint rows.

---

## 9. Decisions (confirmed 2026-11-29)

1. **Staff visibility: No.** Care staff never see complaints in the staff app. Admins record the staff member's side as an internal note.
2. **Client-facing replies are signed "VCare Support".** The admin's name is stored (`author_name`) but only shown on the admin side.
3. **Safety tile lists all four hotlines**, each a `tel:` link. Move `CONTACT_NUMBERS` from `client/src/modules/public/BookingSuccessPage.jsx` into `client/src/constants/company.js` and import it in both places (it is also duplicated in `WorkerRegistrationSuccessPage.jsx` and `ProductDetailPage.jsx`).
