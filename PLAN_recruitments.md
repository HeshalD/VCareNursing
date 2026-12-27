# Plan: Recruitments for internal staff

Status: BUILT 2026-12-26 (all 5 phases), uncommitted, not deployed. Migrated on the local DB. 11 new tests pass. Reports, profile, salary sheet and payslip preview checked in a browser; the Add staff and Approve application forms are tested on the server side only. Figures are from the local copy of production on that date.

## Goal
Track staff recruitments per recruiter by period, the same way as registrations and bookings, and let them be paid through the internal staff salary sheet.

## Decisions
| Question | Answer |
|---|---|
| When does a recruit count? | The day the staff member is added or their application is accepted |
| How is it paid? | The admin building the salary sheet decides: per recruit, goal, both or nothing |
| Recruiter changed later? | The credit moves to the new recruiter |
| Staff with no recruiter? | Not allowed |
| From when does pay count? | 1 January 2027. Older recruits can be bulk imported if needed |
| Staff member deleted? | The recruitment record is deleted too |

## Rules
1. A recruit belongs to their **current** recruiter (`is_current`). Every count uses this, so changing the recruiter moves the credit.
2. Each recruit has a `recruited_on` date (Sri Lanka day). Changing the recruiter never changes it.
3. Reports show every record, including the 216 since 1 October. Salary only uses recruits on or after the pay start date.
4. A recruit is settled once. When a sheet is finalized, that month's recruits are stamped with it. If the recruiter changes afterwards, the credit moves in reports but the new recruiter is not paid for that recruit.
5. The 1,213 older recruits have no names or dates. They only appear in All time, labelled "before October 2026", and never in pay.
6. Someone who already has a staff profile is not a new recruit, even if they apply again.

---

## Phase 1: Database and counting rules
`backend/migrate.js`
- `staff_recruiter_assignments`: add `recruited_on DATE`, `commission_amount NUMERIC(12,2) DEFAULT 0`, `settled_sheet_id`. Fill `recruited_on` from the staff profile's `created_at` for existing rows.
- Deleting a staff profile deletes its recruitment record too (the existing `ON DELETE CASCADE`), so counts go down. Finalized salary sheets keep their amounts.
- `internal_staff`: add `legacy_recruited_count`, filled **once** as stored count minus existing records (1,213 in total). The old `staff_recruited_count` is no longer read or updated.
- `internal_staff_salary_sheets`: add `recruitment_pay_mode` (`NONE`, `PER_RECRUIT`, `GOAL`, `BOTH`), `recruitment_commission_amount`, `recruitment_goal_amount`.

`backend/services/recruiterService.js`
- One shared query for counts and lists by recruiter and date range, used by every screen and by salary.
- Crediting checks that the person is Active and has the Recruiter role.
- Switching copies `recruited_on` and `settled_sheet_id` to the new row, and resets `commission_amount` to 0.
- `RECRUITMENT_PAY_START` constant for the pay start date.

**Done when:** the counts match the current 216 records and running the migration twice changes nothing.

## Phase 2: Recruiter is always required
- **Add staff** (`staffController.createStaffProfile`): reject the request before anything is saved if there is no valid recruiter. Save the user, profile and credit in one transaction.
- **Approve application** (`staffAppController.acceptApplication`): same rule, with the credit moved inside the existing transaction. If the applicant already has a staff profile, link it as today but skip the credit and tell the admin why.
- **Forms** (`proxy_user_management.jsx`, `WorkerVerificationDetailsPage.jsx`): make the dropdown required and remove "None".
- **Dropdown access:** new `GET /recruiters/options`, returning only id and name of active recruiters. Allowed for `STAFF_PROXY_CREATE` or `APPLICATION_ACCEPT`, so staff without "View Recruiters" are not blocked.
- **Deleting an internal staff member** who has recruitments: show "deactivate instead" rather than the current server error.

**Done when:** neither route can create a staff member without a recruiter, and a failed credit leaves nothing half saved.

## Phase 3: Reporting
- **Recruitments page** (`/admin/recruitments`, permission `VIEW_RECRUITERS`): built like the Salespersons page and sharing its period bar (week, this month, previous month, this year, all time, custom). Shows totals, comparison with the previous period, and count and share per recruiter, with CSV export.
- **Recruiter detail page** (`/admin/recruitments/:id`): each recruit's name, code, date, source (direct, application or import) and whether they have been assigned to a booking yet.
- **Internal staff list:** recruits column for recruiters, also in the CSV export.
- **Internal staff profile:** Recruitments stat, tab and chart bar.
- Add "This week" to the internal staff period bar, which does not have it today. Registrations and bookings get it too.

**Done when:** the page, list and profile show the same number for the same recruiter and period.

## Phase 4: Salary
- **Salary builder:** new "Recruitment pay" card, separate from registrations because some people are both Sales and Recruiter.
  - *Pay per recruit:* one amount applied to everyone, with each recruit editable.
  - *Pay per goal:* fixed reward when the monthly target is met. Uses the existing goals with a new type, `RECRUITMENT_COUNT`.
  - Both off by default, so nothing is paid unless the admin chooses it.
- **Goal form** on the profile: choose Registrations or Recruitments.
- **Totals:** add recruitment pay to the server calculation, `client/src/utils/internalSalary.js`, the payroll list, preview, PDF payslip and WhatsApp amount.
- **Finalize:** recalculate, then stamp that month's recruits. **Reopen:** clear the stamps.

**Done when:** the builder, payroll list, PDF and saved transaction all show the same net pay, and finalizing, reopening and finalizing again does not pay twice.

## Phase 5: Bulk import
- **New staff sheet:** `recruiter_email` becomes required, except for `PENDING_MIGRATION` rows. Add an optional `recruited_on`, defaulting to the import day.
- **New Recruitments sheet** for staff already in the system: `staff_code`, `recruiter_email`, `recruited_on`. The existing preview step lists unknown staff, unknown recruiters, future dates and staff who already have a recruiter.
- Importing a named older recruit lowers that recruiter's "before October 2026" figure by one, never below 0, so All time does not double count.
- Imported recruits only reach salary if `recruited_on` is on or after the pay start date. If that month is already finalized, reopen the sheet, or add an allowance if it is already paid.

**Done when:** importing the same file twice adds nothing the second time.

---

## Tests
New `backend/tests/recruitments.test.js`, added to `npm test`: required recruiter, rollback on failure, repeat applicant, switching before and after finalizing, month boundaries in Sri Lanka time, pay start date, each pay mode, reopen, import twice.
Then a browser check of add staff, approve application, reports, salary sheet and payslip.

## Deploy
1. Back up `staff_recruiter_assignments`, `internal_staff` and `internal_staff_salary_sheets`.
2. Run `npm run migrate`.
3. Check that everyone who should see the page has `VIEW_RECRUITERS`.
4. Set a recruiter for the 6 staff added since 1 October who have none.

## Not included
- Paying only after a first booking. The detail page shows who has worked, so the admin can judge.
- Automatic rates per recruiter.
- Names and dates for the 1,213 older recruits, unless your client supplies a list to import.
